import { getDb } from './db';
import type { HardwareSnapshot } from './hardwareMonitor';

export type HardwareCollectionState = 'ok' | 'partial' | 'unavailable';

export interface HardwareTelemetryAttempt {
  targetId: string;
  collectedAt: number;
  sourceSampledAt: number | null;
  state: HardwareCollectionState;
  errorCode: string | null;
  snapshot: HardwareSnapshot | null;
}

export interface HardwareStorageRow {
  sampleId: number;
  targetId: string;
  collectedAt: number;
  sourceSampledAt: number | null;
  state: string;
  errorCode: string | null;
  payloadVersion: number | null;
  payload: HardwareSnapshot | null;
}

export interface HardwareStorageHeader {
  sampleId: number;
  targetId: string;
  collectedAt: number;
  sourceSampledAt: number | null;
  state: string;
  errorCode: string | null;
  payloadVersion: number | null;
  bootId: string | null;
  uptimeSeconds: number | null;
  logicalCores: number | null;
  cpuUtilMilli: number | null;
  load1Milli: number | null;
  load5Milli: number | null;
  load15Milli: number | null;
  cpuPowerMilli: number | null;
  memoryArchitecture: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}

export interface HardwareBootHistoryRow {
  collectedAt: number;
  bootId: string | null;
  hostError: boolean;
}

const STATE_TO_CODE: Record<HardwareCollectionState, number> = {
  unavailable: 0,
  ok: 1,
  partial: 2,
};
const CODE_TO_STATE: Record<number, string> = {
  0: 'unavailable',
  1: 'ok',
  2: 'partial',
};
const ARCHITECTURE_TO_CODE = { 'host-only': 1, unified: 2 } as const;
const CODE_TO_ARCHITECTURE = { 1: 'host-only', 2: 'unified' } as const;
const MEMORY_POOL_TO_CODE = { dedicated: 1, 'host-unified': 2 } as const;
const CODE_TO_MEMORY_POOL = { 1: 'dedicated', 2: 'host-unified' } as const;
const COMPONENT_TO_CODE = { cpu: 1, mainboard: 2, storage: 3, other: 4 } as const;
const CODE_TO_COMPONENT = { 1: 'cpu', 2: 'mainboard', 3: 'storage', 4: 'other' } as const;
const ACCELERATOR_FIELD_BITS = {
  utilizationPercent: 1,
  temperatureC: 2,
  boardPowerDrawWatts: 4,
  boardPowerLimitWatts: 8,
  memoryUsedBytes: 16,
  memoryTotalBytes: 32,
} as const;
const ACCELERATOR_FIELDS = Object.keys(ACCELERATOR_FIELD_BITS) as Array<keyof typeof ACCELERATOR_FIELD_BITS>;

function scaled(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1_000);
}

function unscaled(value: number | null): number | null {
  return value === null ? null : value / 1_000;
}

function stateCode(state: HardwareCollectionState): number {
  return STATE_TO_CODE[state];
}

function getOrCreateTargetKey(targetId: string): number {
  const db = getDb();
  db.prepare('INSERT OR IGNORE INTO hardware_target_dim (target_id) VALUES (?)').run(targetId);
  return Number((db.prepare('SELECT target_key AS key FROM hardware_target_dim WHERE target_id = ?')
    .get(targetId) as { key: number }).key);
}

function getOrCreateCollectionErrorKey(errorCode: string): number {
  const db = getDb();
  db.prepare('INSERT OR IGNORE INTO hardware_collection_error_dim (code) VALUES (?)').run(errorCode);
  return Number((db.prepare('SELECT error_key AS key FROM hardware_collection_error_dim WHERE code = ?')
    .get(errorCode) as { key: number }).key);
}

function getOrCreateBootKey(targetKey: number, bootId: string): number {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO hardware_boot_dim (target_key, boot_id)
    VALUES (?, ?)
  `).run(targetKey, bootId);
  return Number((db.prepare(`
    SELECT boot_key AS key
    FROM hardware_boot_dim
    WHERE target_key = ? AND boot_id = ?
  `).get(targetKey, bootId) as { key: number }).key);
}

function getOrCreateFilesystemKey(
  targetKey: number,
  filesystem: HardwareSnapshot['filesystems'][number],
): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO hardware_filesystem_dim (
      target_key, filesystem_id, label, mount_point
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(target_key, filesystem_id) DO UPDATE SET
      label = excluded.label,
      mount_point = excluded.mount_point
  `).run(targetKey, filesystem.id, filesystem.label, filesystem.mountPoint);
  return Number((db.prepare(`
    SELECT filesystem_key AS key
    FROM hardware_filesystem_dim
    WHERE target_key = ? AND filesystem_id = ?
  `).get(targetKey, filesystem.id) as { key: number }).key);
}

function getOrCreateAcceleratorKey(
  targetKey: number,
  accelerator: HardwareSnapshot['accelerators'][number],
): number {
  const db = getDb();
  const supportedMask = accelerator.supportedFields.reduce(
    (mask, field) => mask | (ACCELERATOR_FIELD_BITS[field as keyof typeof ACCELERATOR_FIELD_BITS] ?? 0),
    0,
  );
  db.prepare(`
    INSERT INTO hardware_accelerator_dim (
      target_key, accelerator_id, name, supported_mask, memory_pool
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(target_key, accelerator_id) DO UPDATE SET
      name = excluded.name,
      supported_mask = excluded.supported_mask,
      memory_pool = excluded.memory_pool
  `).run(
    targetKey,
    accelerator.id,
    accelerator.name,
    supportedMask,
    MEMORY_POOL_TO_CODE[accelerator.memoryPool],
  );
  return Number((db.prepare(`
    SELECT accelerator_key AS key
    FROM hardware_accelerator_dim
    WHERE target_key = ? AND accelerator_id = ?
  `).get(targetKey, accelerator.id) as { key: number }).key);
}

function getOrCreateTemperatureKey(
  targetKey: number,
  temperature: HardwareSnapshot['temperatures'][number],
): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO hardware_temperature_dim (
      target_key, temperature_id, label, component_type,
      warning_milli, critical_milli
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(target_key, temperature_id) DO UPDATE SET
      label = excluded.label,
      component_type = excluded.component_type,
      warning_milli = excluded.warning_milli,
      critical_milli = excluded.critical_milli
  `).run(
    targetKey,
    temperature.id,
    temperature.label,
    COMPONENT_TO_CODE[temperature.componentType],
    scaled(temperature.warningC),
    scaled(temperature.criticalC),
  );
  return Number((db.prepare(`
    SELECT temperature_key AS key
    FROM hardware_temperature_dim
    WHERE target_key = ? AND temperature_id = ?
  `).get(targetKey, temperature.id) as { key: number }).key);
}

/** Insert one attempt. The caller may wrap multiple calls in a transaction. */
export function insertHardwareAttempt(attempt: HardwareTelemetryAttempt): void {
  const db = getDb();
  const targetKey = getOrCreateTargetKey(attempt.targetId);
  const snapshot = attempt.snapshot;
  const bootKey = snapshot ? getOrCreateBootKey(targetKey, snapshot.host.bootId) : null;
  const collectionErrorKey = attempt.errorCode ? getOrCreateCollectionErrorKey(attempt.errorCode) : null;

  db.prepare(`
    INSERT OR REPLACE INTO hardware_sample (
      target_key, collected_at, source_sampled_at, state,
      collection_error_key, boot_key, uptime_seconds, logical_cores,
      cpu_util_milli, load1_milli, load5_milli, load15_milli, cpu_power_milli,
      memory_architecture, memory_used_bytes, memory_total_bytes,
      payload_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    targetKey,
    attempt.collectedAt,
    attempt.sourceSampledAt,
    stateCode(attempt.state),
    collectionErrorKey,
    bootKey,
    snapshot?.host.uptimeSeconds ?? null,
    snapshot?.cpu.logicalCores ?? null,
    scaled(snapshot?.cpu.utilizationPercent ?? null),
    scaled(snapshot?.cpu.load1 ?? null),
    scaled(snapshot?.cpu.load5 ?? null),
    scaled(snapshot?.cpu.load15 ?? null),
    scaled(snapshot?.cpu.powerDrawWatts ?? null),
    snapshot ? ARCHITECTURE_TO_CODE[snapshot.memory.architecture] : null,
    snapshot?.memory.usedBytes ?? null,
    snapshot?.memory.totalBytes ?? null,
    snapshot ? snapshot.version : null,
  );

  const sampleId = Number((db.prepare(`
    SELECT sample_id AS id
    FROM hardware_sample
    WHERE target_key = ? AND collected_at = ?
  `).get(targetKey, attempt.collectedAt) as { id: number }).id);

  db.prepare('DELETE FROM hardware_filesystem_value WHERE sample_id = ?').run(sampleId);
  db.prepare('DELETE FROM hardware_accelerator_value WHERE sample_id = ?').run(sampleId);
  db.prepare('DELETE FROM hardware_temperature_value WHERE sample_id = ?').run(sampleId);
  db.prepare('DELETE FROM hardware_sample_error WHERE sample_id = ?').run(sampleId);

  if (!snapshot) return;

  const filesystemInsert = db.prepare(`
    INSERT INTO hardware_filesystem_value (
      sample_id, filesystem_key, used_bytes, total_bytes
    ) VALUES (?, ?, ?, ?)
  `);
  for (const filesystem of snapshot.filesystems) {
    filesystemInsert.run(
      sampleId,
      getOrCreateFilesystemKey(targetKey, filesystem),
      filesystem.usedBytes,
      filesystem.totalBytes,
    );
  }

  const acceleratorInsert = db.prepare(`
    INSERT INTO hardware_accelerator_value (
      sample_id, accelerator_key, memory_used_bytes, memory_total_bytes,
      utilization_milli, temperature_milli, power_milli, power_limit_milli
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const accelerator of snapshot.accelerators) {
    acceleratorInsert.run(
      sampleId,
      getOrCreateAcceleratorKey(targetKey, accelerator),
      accelerator.memoryUsedBytes,
      accelerator.memoryTotalBytes,
      scaled(accelerator.utilizationPercent),
      scaled(accelerator.temperatureC),
      scaled(accelerator.boardPowerDrawWatts),
      scaled(accelerator.boardPowerLimitWatts),
    );
  }

  const temperatureInsert = db.prepare(`
    INSERT INTO hardware_temperature_value (
      sample_id, temperature_key, temperature_milli
    ) VALUES (?, ?, ?)
  `);
  for (const temperature of snapshot.temperatures) {
    temperatureInsert.run(
      sampleId,
      getOrCreateTemperatureKey(targetKey, temperature),
      scaled(temperature.temperatureC),
    );
  }

  const errorInsert = db.prepare(`
    INSERT INTO hardware_sample_error (sample_id, component, code)
    VALUES (?, ?, ?)
  `);
  for (const error of snapshot.errors) errorInsert.run(sampleId, error.component, error.code);
}

export function storeHardwareAttempt(attempt: HardwareTelemetryAttempt): void {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    insertHardwareAttempt(attempt);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function decodeAcceleratorFields(mask: number): string[] {
  return ACCELERATOR_FIELDS.filter((field) => (mask & ACCELERATOR_FIELD_BITS[field]) !== 0);
}

interface HardwareBaseDbRow {
  sampleId: number;
  targetId: string;
  collectedAt: number;
  sourceSampledAt: number | null;
  stateCode: number;
  errorCode: string | null;
  payloadVersion: number | null;
  bootId: string | null;
  uptimeSeconds: number | null;
  logicalCores: number | null;
  cpuUtilMilli: number | null;
  load1Milli: number | null;
  load5Milli: number | null;
  load15Milli: number | null;
  cpuPowerMilli: number | null;
  memoryArchitecture: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}

function hardwareSampleScope(
  targetId: string,
  from: number,
  to: number,
  sampleId?: number,
): { clause: string; params: Array<string | number> } {
  return sampleId === undefined
    ? {
      clause: 't.target_id = ? AND s.collected_at >= ? AND s.collected_at < ?',
      params: [targetId, from, to],
    }
    : {
      clause: 't.target_id = ? AND s.sample_id = ?',
      params: [targetId, sampleId],
    };
}

function readHardwareBaseRows(
  targetId: string,
  from: number,
  to: number,
  order: 'ASC' | 'DESC',
  sampleId?: number,
  limit?: number,
): HardwareBaseDbRow[] {
  const db = getDb();
  const orderBy = order === 'DESC' ? 'DESC' : 'ASC';
  const scope = hardwareSampleScope(targetId, from, to, sampleId);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid hardware header limit');
  const query = `
    SELECT s.sample_id AS sampleId,
           t.target_id AS targetId,
           s.collected_at AS collectedAt,
           s.source_sampled_at AS sourceSampledAt,
           s.state AS stateCode,
           e.code AS errorCode,
           s.payload_version AS payloadVersion,
           b.boot_id AS bootId,
           s.uptime_seconds AS uptimeSeconds,
           s.logical_cores AS logicalCores,
           s.cpu_util_milli AS cpuUtilMilli,
           s.load1_milli AS load1Milli,
           s.load5_milli AS load5Milli,
           s.load15_milli AS load15Milli,
           s.cpu_power_milli AS cpuPowerMilli,
           s.memory_architecture AS memoryArchitecture,
           s.memory_used_bytes AS memoryUsedBytes,
           s.memory_total_bytes AS memoryTotalBytes
    FROM hardware_sample s
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    LEFT JOIN hardware_collection_error_dim e ON e.error_key = s.collection_error_key
    LEFT JOIN hardware_boot_dim b ON b.boot_key = s.boot_key
    WHERE ${scope.clause}
    ORDER BY s.collected_at ${orderBy}
    ${limit === undefined ? '' : 'LIMIT ?'}
  `;
  // JSON transfer avoids one native-to-JS property conversion per scalar cell.
  // Preserve the query's chronological order, including descending reads.
  const fields = ['sampleId', 'targetId', 'collectedAt', 'sourceSampledAt', 'stateCode', 'errorCode',
    'payloadVersion', 'bootId', 'uptimeSeconds', 'logicalCores', 'cpuUtilMilli', 'load1Milli',
    'load5Milli', 'load15Milli', 'cpuPowerMilli', 'memoryArchitecture', 'memoryUsedBytes', 'memoryTotalBytes'];
  const objectFields = fields.map((field) => `'${field}', "${field}"`).join(', ');
  const batch = db.prepare(`SELECT json_group_array(json_object(${objectFields})) AS rows FROM (${query})`)
    .get(...scope.params, ...(limit === undefined ? [] : [limit]));
  return JSON.parse(batch?.rows as string) as HardwareBaseDbRow[];
}

function hardwareHeader(row: HardwareBaseDbRow): HardwareStorageHeader {
  return {
    sampleId: row.sampleId,
    targetId: row.targetId,
    collectedAt: row.collectedAt,
    sourceSampledAt: row.sourceSampledAt,
    state: CODE_TO_STATE[row.stateCode] ?? 'invalid',
    errorCode: row.errorCode,
    payloadVersion: row.payloadVersion,
    bootId: row.bootId,
    uptimeSeconds: row.uptimeSeconds,
    logicalCores: row.logicalCores,
    cpuUtilMilli: row.cpuUtilMilli,
    load1Milli: row.load1Milli,
    load5Milli: row.load5Milli,
    load15Milli: row.load15Milli,
    cpuPowerMilli: row.cpuPowerMilli,
    memoryArchitecture: row.memoryArchitecture,
    memoryUsedBytes: row.memoryUsedBytes,
    memoryTotalBytes: row.memoryTotalBytes,
  };
}

export function readHardwareHeaders(
  targetId: string,
  from: number,
  to: number,
  order: 'ASC' | 'DESC' = 'ASC',
  limit?: number,
): HardwareStorageHeader[] {
  return readHardwareBaseRows(targetId, from, to, order, undefined, limit).map(hardwareHeader);
}

function emptySnapshot(row: {
  sourceSampledAt: number | null;
  payloadVersion: number | null;
  bootId: string | null;
  uptimeSeconds: number | null;
  logicalCores: number | null;
  cpuUtilMilli: number | null;
  load1Milli: number | null;
  load5Milli: number | null;
  load15Milli: number | null;
  cpuPowerMilli: number | null;
  memoryArchitecture: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}): HardwareSnapshot {
  return {
    version: row.payloadVersion as 1,
    sampledAt: row.sourceSampledAt as number,
    host: {
      bootId: row.bootId as string,
      uptimeSeconds: row.uptimeSeconds,
    },
    cpu: {
      logicalCores: row.logicalCores as number,
      utilizationPercent: unscaled(row.cpuUtilMilli),
      load1: unscaled(row.load1Milli),
      load5: unscaled(row.load5Milli),
      load15: unscaled(row.load15Milli),
      powerDrawWatts: unscaled(row.cpuPowerMilli),
    },
    memory: {
      architecture: CODE_TO_ARCHITECTURE[row.memoryArchitecture as 1 | 2] as HardwareSnapshot['memory']['architecture'],
      usedBytes: row.memoryUsedBytes,
      totalBytes: row.memoryTotalBytes,
    },
    filesystems: [],
    accelerators: [],
    temperatures: [],
    errors: [],
  };
}

/** Batch child values in bounded sample-ID chunks inside SQLite. This avoids materializing a
 * second, million-row JS object graph while retaining every raw value and
 * the original resource ordering for the normal snapshot validator. */
function* resourceRows(query: string, fields: string[], params: Array<string | number>): Generator<Record<string, unknown>> {
  const objectFields = fields.map((field) => `'${field}', "${field}"`).join(', ');
  const grouped = getDb().prepare(`
    SELECT json_group_array(json_object(${objectFields})) AS resources
    FROM (${query})
    GROUP BY CAST(sampleId / 256 AS INTEGER)
  `);
  for (const batch of grouped.iterate(...params)) {
    yield* JSON.parse(batch.resources as string) as Array<Record<string, unknown>>;
  }
}

export function readHardwareRows(
  targetId: string,
  from: number,
  to: number,
  order: 'ASC' | 'DESC' = 'ASC',
  sampleId?: number,
): HardwareStorageRow[] {
  const scope = hardwareSampleScope(targetId, from, to, sampleId);
  const result = readHardwareBaseRows(targetId, from, to, order, sampleId).map((row) => {
    return {
      sampleId: row.sampleId, targetId: row.targetId,
      collectedAt: row.collectedAt, sourceSampledAt: row.sourceSampledAt,
      state: CODE_TO_STATE[row.stateCode] ?? 'invalid', errorCode: row.errorCode, payloadVersion: row.payloadVersion,
      payload: row.stateCode === 0 ? null : emptySnapshot(row),
    } satisfies HardwareStorageRow;
  });
  const bySample = new Map(result.map((row) => [row.sampleId, row]));

  for (const row of resourceRows(`
    SELECT v.sample_id AS sampleId,
           d.filesystem_id AS id,
           d.label,
           d.mount_point AS mountPoint,
           v.used_bytes AS usedBytes,
           v.total_bytes AS totalBytes
    FROM hardware_filesystem_value v
    JOIN hardware_filesystem_dim d ON d.filesystem_key = v.filesystem_key
    JOIN hardware_sample s ON s.sample_id = v.sample_id
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    WHERE ${scope.clause}
    ORDER BY s.collected_at ASC, v.filesystem_key ASC
  `,['sampleId', 'id', 'label', 'mountPoint', 'usedBytes', 'totalBytes'], scope.params)) {
    const sample = bySample.get(Number(row.sampleId));
    if (sample?.payload) sample.payload.filesystems.push({
      id: String(row.id),
      label: String(row.label),
      mountPoint: String(row.mountPoint),
      usedBytes: Number(row.usedBytes),
      totalBytes: Number(row.totalBytes),
    });
  }

  for (const row of resourceRows(`
    SELECT v.sample_id AS sampleId,
           d.accelerator_id AS id,
           d.name,
           d.supported_mask AS supportedMask,
           d.memory_pool AS memoryPool,
           v.memory_used_bytes AS memoryUsedBytes,
           v.memory_total_bytes AS memoryTotalBytes,
           v.utilization_milli AS utilizationMilli,
           v.temperature_milli AS temperatureMilli,
           v.power_milli AS powerMilli,
           v.power_limit_milli AS powerLimitMilli
    FROM hardware_accelerator_value v
    JOIN hardware_accelerator_dim d ON d.accelerator_key = v.accelerator_key
    JOIN hardware_sample s ON s.sample_id = v.sample_id
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    WHERE ${scope.clause}
    ORDER BY s.collected_at ASC, v.accelerator_key ASC
  `,['sampleId', 'id', 'name', 'supportedMask', 'memoryPool', 'memoryUsedBytes', 'memoryTotalBytes', 'utilizationMilli', 'temperatureMilli', 'powerMilli', 'powerLimitMilli'], scope.params)) {
    const sample = bySample.get(Number(row.sampleId));
    if (sample?.payload) sample.payload.accelerators.push({
      id: String(row.id),
      name: String(row.name),
      supportedFields: decodeAcceleratorFields(Number(row.supportedMask)) as HardwareSnapshot['accelerators'][number]['supportedFields'],
      memoryPool: CODE_TO_MEMORY_POOL[Number(row.memoryPool) as 1 | 2] as HardwareSnapshot['accelerators'][number]['memoryPool'],
      memoryUsedBytes: row.memoryUsedBytes === null ? null : Number(row.memoryUsedBytes),
      memoryTotalBytes: row.memoryTotalBytes === null ? null : Number(row.memoryTotalBytes),
      utilizationPercent: unscaled(row.utilizationMilli === null ? null : Number(row.utilizationMilli)),
      temperatureC: unscaled(row.temperatureMilli === null ? null : Number(row.temperatureMilli)),
      boardPowerDrawWatts: unscaled(row.powerMilli === null ? null : Number(row.powerMilli)),
      boardPowerLimitWatts: unscaled(row.powerLimitMilli === null ? null : Number(row.powerLimitMilli)),
    });
  }

  // Dimension metadata and repeated readings are immutable within this read.
  // Intern them so validation can reuse identical sensor objects without
  // dropping any colder/unknown sensor or its corruption checks.
  const temperatureDimensions = getDb().prepare(`
    SELECT temperature_key AS key, temperature_id AS id, label,
           component_type AS componentType, warning_milli AS warningMilli,
           critical_milli AS criticalMilli
    FROM hardware_temperature_dim
  `).all() as Array<Record<string, unknown>>;
  const dimensions = new Map(temperatureDimensions.map((d) => [Number(d.key), {
    id: String(d.id), label: String(d.label),
    componentType: CODE_TO_COMPONENT[Number(d.componentType) as 1 | 2 | 3 | 4],
    warningC: unscaled(d.warningMilli === null ? null : Number(d.warningMilli)),
    criticalC: unscaled(d.criticalMilli === null ? null : Number(d.criticalMilli)),
  }]));
  const readings = new Map<number, Map<number | null, HardwareSnapshot['temperatures'][number]>>();
  // Read sensors through their (sample_id, temperature_key) primary key.
  // Grouping after this projection sorts sample rows, not every sensor row.
  const temperatureGroups = getDb().prepare(`
    SELECT json_group_array(json_array(s.sample_id, json((
      SELECT json_group_array(json_array(temperature_key, temperature_milli))
      FROM (
        SELECT v.temperature_key, v.temperature_milli
        FROM hardware_temperature_value v
        WHERE v.sample_id = s.sample_id
        ORDER BY v.temperature_key
      )
    )))) AS readings
    FROM hardware_sample s
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    WHERE ${scope.clause}
    GROUP BY CAST(s.sample_id / 256 AS INTEGER)
  `);
  for (const group of temperatureGroups.iterate(...scope.params)) {
    for (const [sampleId, values] of JSON.parse(group.readings as string) as Array<[number, Array<[number, number | null]>]>) {
      const sample = bySample.get(sampleId);
      if (!sample?.payload) continue;
      for (const [key, milli] of values) {
        const dimension = dimensions.get(key);
        if (!dimension) continue;
        let cache = readings.get(key);
        if (!cache) { cache = new Map(); readings.set(key, cache); }
        let sensor = cache.get(milli);
        if (!sensor) {
          sensor = Object.freeze({ ...dimension, temperatureC: unscaled(milli) });
          if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
          cache.set(milli, sensor);
        }
        sample.payload.temperatures.push(sensor);
      }
    }
  }

  for (const row of resourceRows(`
    SELECT e.sample_id AS sampleId, e.component, e.code
    FROM hardware_sample_error e
    JOIN hardware_sample s ON s.sample_id = e.sample_id
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    WHERE ${scope.clause}
    ORDER BY s.collected_at ASC, e.component ASC, e.code ASC
  `,['sampleId', 'component', 'code'], scope.params)) {
    const sample = bySample.get(Number(row.sampleId));
    if (sample?.payload) sample.payload.errors.push({
      component: String(row.component),
      code: String(row.code),
    });
  }

  return result;
}

/**
 * Reboot detection only needs the boot dimension and host collector errors.
 * Keep this projection scalar so a Realtime status read never reconstructs
 * all historical resource values just to find the last boot transition.
 */
export function readHardwareBootHistory(targetId: string): HardwareBootHistoryRow[] {
  const db = getDb();
  return db.prepare(`
    SELECT s.collected_at AS collectedAt,
           b.boot_id AS bootId,
           EXISTS (
             SELECT 1
             FROM hardware_sample_error e
             WHERE e.sample_id = s.sample_id AND e.component = 'host'
           ) AS hostError
    FROM hardware_sample s
    JOIN hardware_target_dim t ON t.target_key = s.target_key
    LEFT JOIN hardware_boot_dim b ON b.boot_key = s.boot_key
    WHERE t.target_id = ? AND s.state IN (1, 2)
    ORDER BY s.collected_at DESC
  `).all(targetId) as unknown as HardwareBootHistoryRow[];
}

export function deleteHardwareTelemetryBefore(cutoff: number): number {
  const result = getDb().prepare('DELETE FROM hardware_sample WHERE collected_at < ?').run(cutoff) as { changes?: number };
  return Number(result.changes ?? 0);
}
