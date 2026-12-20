import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    sampledAt: 1_000,
    host: { bootId: 'boot-a', uptimeSeconds: 600 },
    cpu: {
      logicalCores: 10,
      utilizationPercent: 20,
      load1: 5,
      load5: 4,
      load15: 3,
    },
    memory: { architecture: 'host-only', usedBytes: 40, totalBytes: 100 },
    filesystems: [{
      id: 'root-disk',
      label: '/',
      mountPoint: '/',
      usedBytes: 60,
      totalBytes: 100,
    }],
    accelerators: [{
      id: 'gpu-a',
      name: 'GPU A',
      supportedFields: ['utilizationPercent', 'temperatureC', 'memoryUsedBytes', 'memoryTotalBytes'],
      memoryPool: 'dedicated',
      memoryUsedBytes: 10,
      memoryTotalBytes: 20,
      utilizationPercent: 20,
      temperatureC: 50,
      boardPowerDrawWatts: null,
      boardPowerLimitWatts: null,
    }],
    temperatures: [{
      id: 'coretemp:temp1',
      label: 'CPU Package',
      componentType: 'cpu',
      temperatureC: 45,
      warningC: 90,
      criticalC: 100,
    }],
    errors: [],
    ...overrides,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-hardware-store-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Keep cleanup tolerant while the TDD red phase has no implementation.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('normalized hardware telemetry storage', () => {
  it('preserves changing sensor values, dimension order and target boundaries in sample-local reads', async () => {
    const { storeHardwareAttempt, readHardwareRows } = await import('../src/hardwareTelemetryStore');
    const expected = new Map<number, unknown[]>();
    for (let index = 300; index > 0; index--) {
      const sensors = [
        { id: 'z-first', label: 'First', componentType: 'cpu', temperatureC: index % 3 ? 45.125 : null, warningC: 90, criticalC: 100 },
        { id: 'a-second', label: 'Second', componentType: 'other', temperatureC: index % 2 ? -10 : 20, warningC: null, criticalC: null },
      ];
      expected.set(index * 1_000, sensors);
      for (const targetId of ['spark', 'other']) {
        storeHardwareAttempt({
          targetId, collectedAt: index * 1_000, sourceSampledAt: index * 1_000,
          state: 'ok', errorCode: null,
          snapshot: snapshot({ sampledAt: index * 1_000, temperatures: targetId === 'spark' ? sensors : [] }) as any,
        });
      }
    }
    for (const order of ['ASC', 'DESC'] as const) {
      const rows = readHardwareRows('spark', 2_000, 300_000, order);
      expect(rows).toHaveLength(298);
      for (const row of rows) expect(row.payload?.temperatures).toEqual(expected.get(row.collectedAt));
      const single = readHardwareRows('spark', 0, 0, order, rows[0].sampleId);
      expect(single).toEqual([rows[0]]);
    }
    expect(readHardwareRows('missing', 0, 301_000)).toEqual([]);
  });

  it('preserves chronological reads, null sensors and resource ordering across transfer chunks', async () => {
    const { storeHardwareAttempt, readHardwareHeaders, readHardwareRows } = await import('../src/hardwareTelemetryStore');
    const sensors = [
      ...(snapshot().temperatures as any[]),
      { id: 'cold', label: 'Cold sensor', componentType: 'other', temperatureC: null, warningC: null, criticalC: null },
    ];
    for (let index = 300; index > 0; index--) {
      storeHardwareAttempt({
        targetId: 'spark', collectedAt: index * 1_000, sourceSampledAt: index * 1_000,
        state: 'ok', errorCode: null,
        snapshot: snapshot({ sampledAt: index * 1_000, temperatures: sensors }) as any,
      });
    }
    const rows = readHardwareRows('spark', 0, 301_000);
    expect(rows).toHaveLength(300);
    expect(rows.map((row) => row.collectedAt)).toEqual(Array.from({ length: 300 }, (_, i) => (i + 1) * 1_000));
    for (const row of rows) {
      expect(row.payload?.temperatures).toEqual(sensors);
      expect(row.payload?.filesystems).toEqual(snapshot().filesystems);
      expect(row.payload?.accelerators).toEqual(snapshot().accelerators);
    }
    expect(readHardwareRows('spark', 0, 301_000, 'DESC').map((row) => row.collectedAt))
      .toEqual(rows.map((row) => row.collectedAt).reverse());
    expect(readHardwareHeaders('spark', 0, 301_000, 'DESC', 2).map((row) => row.collectedAt))
      .toEqual([300_000, 299_000]);
    for (const limit of [0, -1, 1.5, Infinity]) {
      expect(() => readHardwareHeaders('spark', 0, 301_000, 'DESC', limit)).toThrow('Invalid hardware header limit');
    }
  });

  it('stores numeric samples and dynamic resources without a JSON payload column', async () => {
    const { getDb } = await import('../src/db');
    const { storeHardwareAttempt, readHardwareHeaders, readHardwareRows } = await import('../src/hardwareTelemetryStore');
    const db = getDb();

    storeHardwareAttempt({
      targetId: 'spark',
      collectedAt: 1_000,
      sourceSampledAt: 1_000,
      state: 'ok',
      errorCode: null,
      snapshot: snapshot() as any,
    });

    const columns = db.prepare('PRAGMA table_info(hardware_sample)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain('payload');
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_sample').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT cpu_util_milli, memory_used_bytes FROM hardware_sample').get())
      .toEqual({ cpu_util_milli: 20_000, memory_used_bytes: 40 });

    const rows = readHardwareRows('spark', 0, 2_000);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({
      version: 1,
      accelerators: [{ id: 'gpu-a', utilizationPercent: 20 }],
      temperatures: [{ id: 'coretemp:temp1', temperatureC: 45 }],
    });

    const headers = readHardwareHeaders('spark', 0, 2_000, 'DESC');
    expect(headers).toHaveLength(1);
    expect(headers[0]).toMatchObject({
      sampleId: expect.any(Number),
      state: 'ok',
      bootId: 'boot-a',
    });
    const latest = readHardwareRows('spark', 0, 2_000, 'DESC', headers[0].sampleId);
    expect(latest).toHaveLength(1);
    expect(latest[0].payload).toMatchObject({
      accelerators: [{ id: 'gpu-a' }],
      temperatures: [{ id: 'coretemp:temp1' }],
    });
  });

  it('keeps resource history when hardware appears or disappears', async () => {
    const { getDb } = await import('../src/db');
    const { storeHardwareAttempt, readHardwareRows } = await import('../src/hardwareTelemetryStore');
    const db = getDb();

    storeHardwareAttempt({
      targetId: 'spark',
      collectedAt: 1_000,
      sourceSampledAt: 1_000,
      state: 'ok',
      errorCode: null,
      snapshot: snapshot() as any,
    });
    storeHardwareAttempt({
      targetId: 'spark',
      collectedAt: 2_000,
      sourceSampledAt: 2_000,
      state: 'ok',
      errorCode: null,
      snapshot: snapshot({
        sampledAt: 2_000,
        accelerators: [{
          ...(snapshot().accelerators as any[])[0],
          id: 'gpu-b',
          name: 'GPU B',
        }],
        temperatures: [],
        filesystems: [
          ...(snapshot().filesystems as any[]),
          { id: 'data-disk', label: '/data', mountPoint: '/data', usedBytes: 10, totalBytes: 100 },
        ],
      }) as any,
    });

    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_accelerator_dim').get()).toEqual({ count: 2 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_temperature_value').get()).toEqual({ count: 1 });
    expect(readHardwareRows('spark', 0, 3_000).map((row) => row.payload?.accelerators?.map((item) => item.id)))
      .toEqual([['gpu-a'], ['gpu-b']]);
    expect(readHardwareRows('spark', 0, 3_000)[0].payload?.filesystems).toHaveLength(1);
    expect(readHardwareRows('spark', 0, 3_000)[1].payload?.filesystems).toHaveLength(2);
  });

  it('deletes old base samples and cascades all dynamic resource values', async () => {
    const { getDb } = await import('../src/db');
    const { deleteHardwareTelemetryBefore, storeHardwareAttempt } = await import('../src/hardwareTelemetryStore');
    const db = getDb();
    for (const collectedAt of [1_000, 2_000]) {
      storeHardwareAttempt({
        targetId: 'spark',
        collectedAt,
        sourceSampledAt: collectedAt,
        state: 'ok',
        errorCode: null,
        snapshot: snapshot({ sampledAt: collectedAt }) as any,
      });
    }

    expect(deleteHardwareTelemetryBefore(2_000)).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_sample').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_filesystem_value').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_accelerator_value').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_temperature_value').get()).toEqual({ count: 1 });
  });
});
