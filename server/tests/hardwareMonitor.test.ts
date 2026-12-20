import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TestAgent {
  url: string;
  close(): Promise<void>;
}

let dataDir: string;
let configPath: string;
let agents: TestAgent[] = [];

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fixed = '/run/hardware-control/config.json';
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) =>
      fs.existsSync(path === fixed ? configPath : path),
    readFileSync: ((path: Parameters<typeof fs.readFileSync>[0], ...args: any[]) =>
      (fs.readFileSync as any)(path === fixed ? configPath : path, ...args)) as typeof fs.readFileSync,
  };
});

function snapshot(overrides: Record<string, any> = {}): Record<string, unknown> {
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
      id: 'root',
      label: '/',
      mountPoint: '/',
      usedBytes: 60,
      totalBytes: 100,
    }],
    accelerators: [{
      id: 'gpu-0',
      name: 'GPU 0',
      supportedFields: [
        'utilizationPercent',
        'temperatureC',
        'boardPowerDrawWatts',
        'boardPowerLimitWatts',
        'memoryUsedBytes',
        'memoryTotalBytes',
      ],
      memoryPool: 'dedicated',
      memoryUsedBytes: 10,
      memoryTotalBytes: 20,
      utilizationPercent: 20,
      temperatureC: 50,
      boardPowerDrawWatts: 100,
      boardPowerLimitWatts: 200,
    }],
    temperatures: [],
    errors: [],
    ...overrides,
  };
}

// The fake agents answer the Connect procedure with protojson built from the
// legacy-shaped fixtures. Field keys are already protojson names; the three
// enum-valued keys and the supportedFields strings change spelling.
const PROTO_ENUM_KEYS: Record<string, Record<string, string>> = {
  architecture: {
    'host-only': 'MEMORY_ARCHITECTURE_HOST_ONLY',
    unified: 'MEMORY_ARCHITECTURE_UNIFIED',
  },
  memoryPool: {
    dedicated: 'ACCELERATOR_MEMORY_POOL_DEDICATED',
    'host-unified': 'ACCELERATOR_MEMORY_POOL_HOST_UNIFIED',
  },
  componentType: {
    cpu: 'TEMPERATURE_COMPONENT_CPU',
    mainboard: 'TEMPERATURE_COMPONENT_MAINBOARD',
    storage: 'TEMPERATURE_COMPONENT_STORAGE',
    other: 'TEMPERATURE_COMPONENT_OTHER',
  },
};

const PROTO_FIELD_NAMES: Record<string, string> = {
  utilizationPercent: 'ACCELERATOR_FIELD_UTILIZATION_PERCENT',
  temperatureC: 'ACCELERATOR_FIELD_TEMPERATURE_C',
  boardPowerDrawWatts: 'ACCELERATOR_FIELD_BOARD_POWER_DRAW_WATTS',
  boardPowerLimitWatts: 'ACCELERATOR_FIELD_BOARD_POWER_LIMIT_WATTS',
  memoryUsedBytes: 'ACCELERATOR_FIELD_MEMORY_USED_BYTES',
  memoryTotalBytes: 'ACCELERATOR_FIELD_MEMORY_TOTAL_BYTES',
};

function protoSnapshotJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? PROTO_FIELD_NAMES[item] ?? item : protoSnapshotJson(item)));
  }
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const enums = PROTO_ENUM_KEYS[key];
    return [key, protoSnapshotJson(enums && typeof item === 'string' ? enums[item] ?? item : item)];
  }));
}

async function listenAgent(
  initial: Record<string, unknown>,
  waitToRespond: (agent: Server) => Promise<void>,
): Promise<TestAgent> {
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer per-host-token') {
      res.statusCode = 401;
      res.end(JSON.stringify({ code: 'unauthenticated', message: 'unauthorized' }));
      return;
    }
    await waitToRespond(server);
    if (res.destroyed) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ snapshot: protoSnapshotJson(initial) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing agent address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeConfig(urls: string[]): void {
  const tokenFiles = urls.map((_, index) => {
    const tokenFile = join(dataDir, `target-${index}.token`);
    writeFileSync(tokenFile, 'per-host-token\n', { mode: 0o600 });
    return tokenFile;
  });
  writeFileSync(configPath, JSON.stringify({ "monitor": {
    groups: [
      { id: 'rebecca', label: 'Rebecca', kind: 'standalone' },
      { id: 'spark-cluster', label: 'Spark cluster', kind: 'cluster' },
    ],
    targets: [
      {
        id: 'rebecca',
        label: 'Rebecca',
        groupId: 'rebecca',
        role: 'Standalone host',
        baseUrl: urls[0],
        tokenFile: tokenFiles[0],
        filesystems: ['/'],
      },
      {
        id: 'spark',
        label: 'Spark · worker',
        groupId: 'spark-cluster',
        role: 'vLLM rank 1',
        baseUrl: urls[1],
        tokenFile: tokenFiles[1],
        filesystems: ['/'],
      },
      {
        id: 'spark2',
        label: 'Spark 2 · head',
        groupId: 'spark-cluster',
        role: 'vLLM rank 0 / HTTP head',
        baseUrl: urls[2],
        tokenFile: tokenFiles[2],
        filesystems: ['/'],
      },
    ],
  } }));
}

function targetKey(db: any, targetId: string): number {
  return Number((db.prepare('SELECT target_key AS key FROM hardware_target_dim WHERE target_id = ?')
    .get(targetId) as { key: number }).key);
}

function patchStoredSample(db: any, targetId: string, collectedAt: number, fields: Record<string, unknown>): void {
  const assignments = Object.keys(fields).map((field) => `${field} = ?`).join(', ');
  db.prepare(`
    UPDATE hardware_sample
    SET ${assignments}
    WHERE target_key = ? AND collected_at = ?
  `).run(...Object.values(fields), targetKey(db, targetId), collectedAt);
}

function seedCorruptSample(
  hardware: { storeHardwareAttemptForTests: (targetId: string, collectedAt: number, state: any, rawSnapshot: Record<string, unknown> | null, errorCode?: string | null) => void },
  db: any,
  targetId: string,
  collectedAt: number,
  fields: Record<string, unknown> = {},
): void {
  hardware.storeHardwareAttemptForTests(targetId, collectedAt, 'ok', snapshot({ sampledAt: collectedAt }));
  patchStoredSample(db, targetId, collectedAt, { memory_architecture: 99, ...fields });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-hardware-monitor-'));
  configPath = join(dataDir, 'hardware.json');
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
  agents = [];
  try {
    const hardware = await import('../src/hardwareMonitor');
    hardware.stopHardwareMonitorSamplerForTests();
  } catch {
    // The implementation may not exist during the initial TDD red run.
  }
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Ignore failed cleanup imports during the red run.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('multi-target Hardware Monitor', () => {
  it('validates topology, keeps credentials secret, and safely disables when absent', async () => {
    const hardware = await import('../src/hardwareMonitor');
      hardware.resetHardwareMonitorConfigForTests();
    expect(hardware.getHardwareTopology()).toMatchObject({
      enabled: false,
      groups: [],
      targets: [],
    });

    writeFileSync(configPath, JSON.stringify({ "monitor": {
      groups: [{ id: 'duplicate', label: 'One', kind: 'cluster' }, { id: 'duplicate', label: 'Two', kind: 'cluster' }],
      targets: [],
    } }));
    hardware.resetHardwareMonitorConfigForTests();
    expect(() => hardware.getHardwareTopology()).toThrow(/duplicate group id/i);

    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    hardware.resetHardwareMonitorConfigForTests();
    const topologyText = JSON.stringify(hardware.getHardwareTopology());
    expect(topologyText).toContain('Spark cluster');
    expect(topologyText).not.toContain('127.0.0.1');
    expect(topologyText).not.toContain('per-host-token');
    expect(topologyText).not.toContain('.token');
  });

  it('rejects public targets even when the legacy public-endpoint override is set', async () => {
    const hardware = await import('../src/hardwareMonitor');
    process.env.HARDWARE_MONITOR_ALLOW_PUBLIC_ENDPOINTS = '1';
    try {
      const tokenFile = join(dataDir, 'public.token');
      writeFileSync(tokenFile, 'secret');
      writeFileSync(configPath, JSON.stringify({ "monitor": {
        groups: [{ id: 'public', label: 'Public', kind: 'standalone' }],
        targets: [{ id: 'public', label: 'Public', groupId: 'public', baseUrl: 'https://example.com', tokenFile, filesystems: [] }],
      } }));
      hardware.resetHardwareMonitorConfigForTests();
      expect(() => hardware.getHardwareTopology()).toThrow(/private endpoint/);
    } finally {
      delete process.env.HARDWARE_MONITOR_ALLOW_PUBLIC_ENDPOINTS;
    }
  });

  it('polls three agents concurrently and computes every fleet summary without double-counting unified memory', { timeout: 15_000 }, async () => {
    // No agent can answer until all three distinct targets have been polled.
    // If polling waits for any earlier response, the request timeout leaves
    // that target missing from coverage rather than passing on elapsed time.
    let releaseResponses!: () => void;
    const responsesReady = new Promise<void>((resolve) => { releaseResponses = resolve; });
    const requestedAgents = new Set<Server>();
    function waitForAllAgents(agent: Server): Promise<void> {
      requestedAgents.add(agent);
      if (requestedAgents.size === 3) releaseResponses();
      return responsesReady;
    }
    agents = [
      await listenAgent(snapshot(), waitForAllAgents),
      await listenAgent(snapshot({
        sampledAt: 2_000,
        cpu: { logicalCores: 20, utilizationPercent: 50, load1: 10, load5: 8, load15: 6 },
        memory: { architecture: 'unified', usedBytes: 50, totalBytes: 100 },
        filesystems: [{ id: 'spark-root', label: '/', mountPoint: '/', usedBytes: 100, totalBytes: 200 }],
        accelerators: [{
          id: 'gb10-spark',
          name: 'NVIDIA GB10',
          supportedFields: ['utilizationPercent', 'temperatureC', 'boardPowerDrawWatts'],
          memoryPool: 'host-unified',
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          utilizationPercent: 60,
          temperatureC: 70,
          boardPowerDrawWatts: 120,
          boardPowerLimitWatts: null,
        }],
      }), waitForAllAgents),
      await listenAgent(snapshot({
        sampledAt: 3_000,
        cpu: { logicalCores: 20, utilizationPercent: 80, load1: 20, load5: 16, load15: 12 },
        memory: { architecture: 'unified', usedBytes: 80, totalBytes: 100 },
        filesystems: [{ id: 'spark2-root', label: '/', mountPoint: '/', usedBytes: 150, totalBytes: 300 }],
        accelerators: [{
          id: 'gb10-spark2',
          name: 'NVIDIA GB10',
          supportedFields: ['utilizationPercent', 'temperatureC', 'boardPowerDrawWatts'],
          memoryPool: 'host-unified',
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          utilizationPercent: 100,
          temperatureC: 60,
          boardPowerDrawWatts: 180,
          boardPowerLimitWatts: null,
        }],
      }), waitForAllAgents),
    ];
    writeConfig(agents.map((agent) => agent.url));
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    try {
      await hardware.sampleHardwareTelemetry({ now: () => 10_000 });
    } finally {
      releaseResponses();
    }
    expect(requestedAgents.size).toBe(3);

    const status = hardware.getHardwareStatus('fleet', 10_001);
    expect(status.coverage).toMatchObject({ reportingTargets: 3, selectedTargets: 3, state: 'complete' });
    expect(status.summary.load).toMatchObject({
      load1: 35,
      logicalCores: 50,
      normalized1: 0.7,
    });
    expect(status.summary.cpu.utilizationPercent).toBeCloseTo(56);
    expect(status.summary.memory).toMatchObject({ usedBytes: 170, totalBytes: 300 });
    // Mixed fleet: the physical pools stay separated — the combined totals
    // above already aggregate both, so the sub-pools split the same bytes.
    expect(status.summary.memory.hostOnly).toEqual({ usedBytes: 40, totalBytes: 100, utilizationPercent: 40 });
    expect(status.summary.memory.unified).toEqual({ usedBytes: 130, totalBytes: 200, utilizationPercent: 65 });
    expect(hardware.getHardwareStatus('target:rebecca', 10_001).summary.memory.unified).toBeNull();
    expect(hardware.getHardwareStatus('target:spark', 10_001).summary.memory.hostOnly).toBeNull();
    expect(hardware.getHardwareStatus('target:spark', 10_001).summary.memory.unified)
      .toEqual({ usedBytes: 50, totalBytes: 100, utilizationPercent: 50 });
    expect(status.summary.storage).toMatchObject({ usedBytes: 310, totalBytes: 600 });
    expect(status.summary.acceleratorMemory).toMatchObject({
      usedBytes: 10,
      totalBytes: 20,
    });
    expect(status.summary.acceleratorMemory.coverage).toMatchObject({
      reported: 1,
      notApplicable: 2,
      state: 'complete',
    });
    expect(status.summary.power.drawWatts).toBe(400);
    expect(status.summary.gpu.utilizationPercent).toBe(60);
    expect(status.summary.temperature).toMatchObject({
      temperatureC: 70,
      source: { targetId: 'spark', targetLabel: 'Spark · worker', deviceLabel: 'NVIDIA GB10' },
    });

    await agents[1].close();
    agents.splice(1, 1);
    await hardware.sampleHardwareTelemetry({ now: () => 20_000 });
    const partial = hardware.getHardwareStatus('fleet', 20_001);
    expect(partial.coverage).toMatchObject({ reportingTargets: 2, selectedTargets: 3, state: 'partial' });
    expect(partial.targets.find((target) => target.id === 'spark')).toMatchObject({
      availability: 'stale',
      latestAttempt: { state: 'unavailable' },
    });
    expect(partial.summary.cpu.utilizationPercent).toBeCloseTo(60);
    expect(partial.summary.power.drawWatts).toBe(280);
  });

  it('preserves aligned history gaps, reboot markers, metric peaks, and refuses to bridge long power gaps', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const base = 1_800_000_000_000;
    hardware.storeHardwareAttemptForTests('spark', base, 'ok', snapshot({
      sampledAt: base,
      host: { bootId: 'boot-a', uptimeSeconds: 100 },
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        boardPowerDrawWatts: 100,
      }],
    }));
    hardware.storeHardwareAttemptForTests('spark', base + 15_000, 'ok', snapshot({
      sampledAt: base + 15_000,
      host: { bootId: 'boot-a', uptimeSeconds: 115 },
      cpu: { logicalCores: 10, utilizationPercent: 40, load1: 6, load5: 4, load15: 3 },
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        boardPowerDrawWatts: 200,
      }],
    }));
    hardware.storeHardwareAttemptForTests('spark', base + 30_000, 'unavailable', null, 'timeout');
    hardware.storeHardwareAttemptForTests('spark', base + 90_000, 'ok', snapshot({
      sampledAt: base + 90_000,
      host: { bootId: 'boot-b', uptimeSeconds: 5 },
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        boardPowerDrawWatts: 300,
      }],
    }));

    const metrics = hardware.getHardwareMetrics({
      scope: 'target:spark',
      from: base,
      to: base + 120_000,
      series: 'summary-and-targets',
    });
    expect(metrics.bucketMs).toBe(15_000);
    expect(metrics.series).toHaveLength(1);
    expect(metrics.series[0].points.map((point) => point.at)).toEqual([
      base,
      base + 15_000,
      base + 30_000,
      base + 45_000,
      base + 60_000,
      base + 75_000,
      base + 90_000,
      base + 105_000,
    ]);
    expect(metrics.series[0].points[2].metrics.power.mean).toBeNull();
    expect(metrics.series[0].rebootMarkers).toEqual([{
      at: base + 90_000,
      targetId: 'spark',
      cause: 'unknown',
    }]);
    expect(metrics.rangeSummary.energy.estimatedBoardEnergyWh).toBeCloseTo(0.625);

    expect(() => hardware.getHardwareMetrics({
      scope: 'fleet',
      from: base,
      to: base + 7 * 24 * 60 * 60 * 1_000 + 1,
      series: 'summary',
    })).toThrowError(expect.objectContaining({ code: 'range_too_large' }));

    const sevenDays = hardware.getHardwareMetrics({
      scope: 'fleet',
      from: base,
      to: base + 7 * 24 * 60 * 60 * 1_000,
      series: 'summary',
    });
    expect(sevenDays.bucketMs).toBe(30 * 60 * 1_000);
    expect(sevenDays.series[0].points.length).toBeLessThanOrEqual(1_000);

    const arbitraryFrom = base + 1_234;
    const arbitrary = hardware.getHardwareMetrics({
      scope: 'fleet',
      from: arbitraryFrom,
      to: arbitraryFrom + 60_000,
      series: 'summary',
    });
    expect(arbitrary.series[0].points[0].at).toBe(arbitraryFrom);
    expect(arbitrary.series[0].points.every((point) => (
      point.at >= arbitrary.from && point.at < arbitrary.to
    ))).toBe(true);
  });

  it('keeps the latest proven reboot visible throughout the current boot', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      host: { bootId: 'boot-a', uptimeSeconds: 100 },
    }));
    hardware.storeHardwareAttemptForTests('spark', 20_000, 'ok', snapshot({
      host: { bootId: 'boot-b', uptimeSeconds: 5 },
    }));
    hardware.storeHardwareAttemptForTests('spark', 30_000, 'ok', snapshot({
      host: { bootId: 'boot-b', uptimeSeconds: 15 },
    }));

    expect(hardware.getHardwareStatus('target:spark', 30_001).targets[0].rebootedAt).toBe(20_000);

    hardware.storeHardwareAttemptForTests('spark', 40_000, 'partial', snapshot({
      host: { bootId: 'unknown', uptimeSeconds: null },
      errors: [{ component: 'host', code: 'read_failed' }],
    }));
    expect(hardware.getHardwareStatus('target:spark', 40_001).targets[0].rebootedAt).toBe(20_000);

    hardware.storeHardwareAttemptForTests('spark', 50_000, 'ok', snapshot({
      host: { bootId: 'boot-b', uptimeSeconds: 35 },
    }));
    expect(hardware.getHardwareStatus('target:spark', 50_001).targets[0].rebootedAt).toBe(20_000);

    hardware.storeHardwareAttemptForTests('spark', 60_000, 'ok', snapshot({
      host: { bootId: 'boot-c', uptimeSeconds: 5 },
    }));
    expect(hardware.getHardwareStatus('target:spark', 60_001).targets[0].rebootedAt).toBe(60_000);
  });

  it('finds reboot transitions across unusable boot samples before the history range', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      host: { bootId: 'boot-a', uptimeSeconds: 100 },
    }));
    hardware.storeHardwareAttemptForTests('spark', 20_000, 'partial', snapshot({
      host: { bootId: 'unknown', uptimeSeconds: null },
      errors: [{ component: 'host', code: 'read_failed' }],
    }));
    hardware.storeHardwareAttemptForTests('spark', 30_000, 'ok', snapshot({
      host: { bootId: 'boot-b', uptimeSeconds: 5 },
    }));

    const metrics = hardware.getHardwareMetrics({
      scope: 'target:spark',
      from: 30_000,
      to: 60_000,
      series: 'targets',
    });
    expect(metrics.series[0].rebootMarkers).toEqual([{
      at: 30_000,
      targetId: 'spark',
      cause: 'unknown',
    }]);
  });

  it('computes fleet bucket peaks and maxima from aligned fleet samples', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const base = 1_800_000_000_000;

    const store = (
      targetId: string,
      at: number,
      values: { cpu: number; load: number; memory: number; storage: number; power: number; gpu: number },
    ) => hardware.storeHardwareAttemptForTests(targetId, at, 'ok', snapshot({
      sampledAt: at,
      cpu: {
        logicalCores: 10,
        utilizationPercent: values.cpu,
        load1: values.load,
        load5: values.load,
        load15: values.load,
      },
      memory: { architecture: 'host-only', usedBytes: values.memory, totalBytes: 100 },
      filesystems: [{
        id: `${targetId}-root`,
        label: '/',
        mountPoint: '/',
        usedBytes: values.storage,
        totalBytes: 100,
      }],
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        id: `${targetId}-gpu`,
        utilizationPercent: values.gpu,
        boardPowerDrawWatts: values.power,
      }],
    }));

    store('rebecca', base, {
      cpu: 0, load: 1, memory: 10, storage: 20, power: 100, gpu: 10,
    });
    store('spark', base, {
      cpu: 0, load: 2, memory: 30, storage: 40, power: 300, gpu: 90,
    });
    store('spark2', base, {
      cpu: 0, load: 3, memory: 0, storage: 0, power: 0, gpu: 50,
    });
    store('rebecca', base + 15_000, {
      cpu: 100, load: 3, memory: 30, storage: 40, power: 300, gpu: 90,
    });
    store('spark', base + 15_000, {
      cpu: 100, load: 4, memory: 10, storage: 20, power: 100, gpu: 10,
    });
    hardware.storeHardwareAttemptForTests('spark2', base + 15_000, 'unavailable', null, 'timeout');

    const metrics = hardware.getHardwareMetrics({
      scope: 'fleet',
      from: base,
      to: base + 61 * 60_000,
      series: 'summary',
    });
    const point = metrics.series[0].points[0];
    expect(metrics.bucketMs).toBe(60_000);
    expect(point.collection).toMatchObject({
      attempts: 6,
      validSamples: 5,
      availabilityPercent: 5 / 6 * 100,
    });
    expect(point.metrics.load.peak).toBe(7);
    expect(point.metrics.normalizedLoad.peak).toBeCloseTo(0.35);
    expect(point.metrics.cpu.peak).toBe(100);
    expect(point.metrics.memory.maxUsedBytes).toBe(40);
    expect(point.metrics.storage.maxUsedBytes).toBe(60);
    expect(point.metrics.power.peak).toBe(400);
    expect(point.metrics.gpu.peak).toBe(50);
  });

  it('keeps series modes equivalent with weighted, missing and unaligned fleet samples', async () => {
    writeConfig(['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103']);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const gpu = (snapshot().accelerators as any[])[0];
    hardware.storeHardwareAttemptForTests('rebecca', 1_000, 'ok', snapshot({
      cpu: { logicalCores: 10, utilizationPercent: 20, load1: 2, load5: 2, load15: 2 },
      memory: { architecture: 'host-only', usedBytes: 10, totalBytes: 100 },
      accelerators: [
        { ...gpu, id: 'first', utilizationPercent: 20, boardPowerDrawWatts: 100, memoryUsedBytes: 0, memoryTotalBytes: 0 },
        { ...gpu, id: 'second', utilizationPercent: 60, boardPowerDrawWatts: 200 },
      ],
    }));
    hardware.storeHardwareAttemptForTests('spark', 1_000, 'partial', snapshot({
      cpu: { logicalCores: 30, utilizationPercent: 80, load1: null, load5: 2, load15: 2 },
      memory: { architecture: 'unified', usedBytes: null, totalBytes: null },
      accelerators: [{ ...gpu, memoryPool: 'host-unified', utilizationPercent: 100, boardPowerDrawWatts: 300 }],
    }));
    hardware.storeHardwareAttemptForTests('rebecca', 1_500, 'partial', snapshot({
      cpu: { logicalCores: 20, utilizationPercent: 10, load1: 4, load5: 4, load15: 4 },
      memory: { architecture: 'host-only', usedBytes: null, totalBytes: null },
      accelerators: [],
    }));
    hardware.storeHardwareAttemptForTests('spark2', 1_000, 'unavailable', null, 'timeout');
    const query = { scope: 'fleet', from: 0, to: 30_000 };
    const all = hardware.getHardwareMetrics({ ...query, series: 'summary-and-targets' });
    const summary = hardware.getHardwareMetrics({ ...query, series: 'summary' });
    const targets = hardware.getHardwareMetrics({ ...query, series: 'targets' });
    expect(summary.series).toEqual(all.series.slice(0, 1));
    expect(targets.series).toEqual(all.series.slice(1));
    expect(summary.rangeSummary).toEqual(all.rangeSummary);
    expect(targets.rangeSummary).toEqual(all.rangeSummary);
    expect(summary.series[0].points[0]).toMatchObject({
      collection: { attempts: 4, validSamples: 3, reportingTargets: 2, selectedTargets: 3 },
      metrics: {
        cpu: { mean: 37.5, peak: 65, logicalCores: 20 },
        normalizedLoad: { mean: 0.2, peak: 0.2 },
        memory: { usedBytes: 10, totalBytes: 100, maxUsedBytes: 10 },
        power: { mean: 600, peak: 600, deviceCount: 3 },
        gpu: { mean: 60, peak: 60, deviceCount: 3 },
      },
    });
  });

  it('keeps temporarily failed, unsupported, and not-applicable coverage distinct', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    hardware.storeHardwareAttemptForTests('rebecca', 10_000, 'partial', snapshot({
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        supportedFields: ['memoryUsedBytes', 'memoryTotalBytes', 'boardPowerDrawWatts'],
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        boardPowerDrawWatts: null,
      }],
      errors: [{ component: 'accelerators', code: 'read_failed' }],
    }));
    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      memory: { architecture: 'unified', usedBytes: 50, totalBytes: 100 },
      accelerators: [{
        ...(snapshot().accelerators as any[])[0],
        memoryPool: 'host-unified',
        supportedFields: ['utilizationPercent'],
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        boardPowerDrawWatts: null,
      }],
    }));
    hardware.storeHardwareAttemptForTests('spark2', 10_000, 'ok', snapshot({
      accelerators: [],
    }));

    const status = hardware.getHardwareStatus('fleet', 10_001);
    expect(status.summary.acceleratorMemory.coverage).toMatchObject({
      reported: 0,
      temporarilyFailed: 1,
      unsupported: 1,
      notApplicable: 1,
    });
    expect(status.summary.power.coverage).toMatchObject({
      reported: 0,
      temporarilyFailed: 1,
      unsupported: 2,
      notApplicable: 0,
    });
  });

  it('classifies explicit empty collector failures as temporary rather than unsupported', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    hardware.storeHardwareAttemptForTests('rebecca', 10_000, 'partial', snapshot({
      filesystems: [],
      accelerators: [],
      temperatures: [],
      errors: [
        { component: 'filesystems', code: 'read_failed' },
        { component: 'accelerators', code: 'collector_unavailable' },
        { component: 'temperatures', code: 'read_failed' },
      ],
    }));

    const summary = hardware.getHardwareStatus('target:rebecca', 10_001).summary;
    expect(summary.storage.coverage).toMatchObject({
      temporarilyFailed: 1,
      unsupported: 0,
    });
    expect(summary.acceleratorMemory.coverage).toMatchObject({
      temporarilyFailed: 1,
      unsupported: 0,
    });
    expect(summary.power.coverage).toMatchObject({
      temporarilyFailed: 1,
      unsupported: 0,
    });
    expect(summary.gpu.coverage).toMatchObject({
      temporarilyFailed: 1,
      unsupported: 0,
    });
    expect(summary.temperature.coverage).toMatchObject({
      temporarilyFailed: 2,
      unsupported: 0,
    });
  });

  it('rejects impossible percentages and duplicate physical device ids', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    expect(() => hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      cpu: { logicalCores: 20, utilizationPercent: 101, load1: 1, load5: 1, load15: 1 },
    }))).toThrow(/utilizationPercent/i);

    const accelerator = (snapshot().accelerators as any[])[0];
    expect(() => hardware.storeHardwareAttemptForTests('spark', 10_001, 'ok', snapshot({
      accelerators: [accelerator, { ...accelerator }],
    }))).toThrow(/duplicate accelerator id/i);

    const sensor = {
      id: 'sensor-1',
      label: 'Sensor 1',
      componentType: 'other',
      temperatureC: 40,
      warningC: null,
      criticalC: null,
    };
    expect(() => hardware.storeHardwareAttemptForTests('spark', 10_002, 'ok', snapshot({
      temperatures: [sensor, { ...sensor }],
    }))).toThrow(/duplicate temperature id/i);
  });

  it('does not create ComfyUI telemetry storage or mix it into hardware history', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comfyui_telemetry_samples'").all()).toEqual([]);

    const status = hardware.getHardwareStatus('fleet', 10_001);
    expect(status.targets.every((item) => item.availability === 'unavailable')).toBe(true);
    expect(status.summary.availability).toEqual({ freshTargets: 0, selectedTargets: 3 });
  });

  it('migrates legacy JSON hardware rows once into normalized storage', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();
    db.exec(`
      CREATE TABLE hardware_telemetry_samples (
        target_id TEXT NOT NULL,
        collected_at INTEGER NOT NULL,
        source_sampled_at INTEGER,
        state TEXT NOT NULL,
        error_code TEXT,
        payload_version INTEGER,
        payload TEXT,
        PRIMARY KEY (target_id, collected_at)
      );
    `);
    db.prepare(`
      INSERT INTO hardware_telemetry_samples (
        target_id, collected_at, source_sampled_at, state, error_code, payload_version, payload
      ) VALUES (?, ?, ?, 'ok', NULL, 1, ?)
    `).run('spark', 10_000, 10_000, JSON.stringify(snapshot({ sampledAt: 10_000 })));

    const first = hardware.getHardwareStatus('target:spark', 10_001);
    expect(first.targets[0]).toMatchObject({
      availability: 'fresh',
      collectedAt: 10_000,
      snapshot: { sampledAt: 10_000 },
    });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hardware_telemetry_samples'").all()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_sample').get()).toEqual({ count: 1 });

    hardware.resetHardwareMonitorConfigForTests();
    const second = hardware.getHardwareStatus('target:spark', 10_002);
    expect(second.targets[0].collectedAt).toBe(10_000);
    expect(db.prepare('SELECT COUNT(*) AS count FROM hardware_sample').get()).toEqual({ count: 1 });
  });

  it('counts distinct reporting targets per bucket, not attempts or buckets', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const base = 1_800_000_000_000;

    hardware.storeHardwareAttemptForTests('rebecca', base, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark', base, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark2', base, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('rebecca', base + 16_000, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('rebecca', base + 17_000, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark2', base + 18_000, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark', base + 19_000, 'unavailable', null, 'timeout');
    hardware.storeHardwareAttemptForTests('rebecca', base + 31_000, 'ok', snapshot());

    const metrics = hardware.getHardwareMetrics({
      scope: 'fleet',
      from: base,
      to: base + 60_000,
      series: 'summary',
    });
    expect(metrics.bucketMs).toBe(15_000);
    const collections = metrics.series[0].points.map((point: any) => point.collection);
    expect(collections).toEqual([
      { attempts: 3, validSamples: 3, availabilityPercent: 100, reportingTargets: 3, selectedTargets: 3 },
      { attempts: 4, validSamples: 3, availabilityPercent: 75, reportingTargets: 2, selectedTargets: 3 },
      { attempts: 1, validSamples: 1, availabilityPercent: 100, reportingTargets: 1, selectedTargets: 3 },
      { attempts: 0, validSamples: 0, availabilityPercent: null, reportingTargets: 0, selectedTargets: 3 },
    ]);
  });

  it('skips malformed stored rows without changing bucket stability or leaking payloads', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    const { setLogSinkForTests } = await import('../src/logger');
    hardware.resetHardwareMonitorConfigForTests();
    const base = 1_800_000_000_000;
    const db = getDb();
    seedCorruptSample(hardware, db, 'spark', base);
    seedCorruptSample(hardware, db, 'spark', base + 15_000, { payload_version: 2 });

    hardware.storeHardwareAttemptForTests('spark', base + 30_000, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('rebecca', base, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark2', base, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark2', base + 15_000, 'unavailable', null, 'timeout');

    const events: Array<Record<string, unknown>> = [];
    setLogSinkForTests((event) => events.push({ ...event }));
    try {
      const metrics = hardware.getHardwareMetrics({
        scope: 'fleet',
        from: base,
        to: base + 60_000,
        series: 'summary',
      });
      const collections = metrics.series[0].points.map((point: any) => point.collection);
      expect(collections).toEqual([
        { attempts: 2, validSamples: 2, availabilityPercent: 100, reportingTargets: 2, selectedTargets: 3 },
        { attempts: 1, validSamples: 0, availabilityPercent: 0, reportingTargets: 0, selectedTargets: 3 },
        { attempts: 1, validSamples: 1, availabilityPercent: 100, reportingTargets: 1, selectedTargets: 3 },
        { attempts: 0, validSamples: 0, availabilityPercent: null, reportingTargets: 0, selectedTargets: 3 },
      ]);

      const malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(2);
      expect(malformed.every((event) => (event.details as any).targetId === 'spark')).toBe(true);
      expect(JSON.stringify(events)).not.toContain('payload');
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('skips invalid stored row metadata and keeps the latest valid snapshot', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    const { setLogSinkForTests } = await import('../src/logger');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({ sampledAt: 10_000 }));
    seedCorruptSample(hardware, db, 'spark', 20_000, { source_sampled_at: 'bad' });
    seedCorruptSample(hardware, db, 'spark', 30_000, { payload_version: 2 });
    seedCorruptSample(hardware, db, 'spark', 40_000, { source_sampled_at: null });

    const events: Array<Record<string, unknown>> = [];
    setLogSinkForTests((event) => events.push({ ...event }));
    try {
      const status = hardware.getHardwareStatus('target:spark', 10_001);
      expect(status.targets[0]).toMatchObject({
        availability: 'fresh',
        collectedAt: 10_000,
        sourceSampledAt: 10_000,
        snapshot: { sampledAt: 10_000 },
      });

      const malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(3);
      expect(malformed.every((event) => (event.details as any).targetId === 'spark')).toBe(true);
      expect(malformed.every((event) => Number.isSafeInteger((event.details as any).collectedAt))).toBe(true);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('bounds malformed-row diagnostics with safe FIFO deduplication', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    const { setLogSinkForTests } = await import('../src/logger');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();
    // Keep a valid sentinel between the oldest malformed row and the rest.
    // The history reboot lookup can then stop at the sentinel instead of
    // perturbing the diagnostic FIFO while the eviction assertions run.
    hardware.storeHardwareAttemptForTests('spark', 3, 'ok', snapshot({ sampledAt: 3 }));
    seedCorruptSample(hardware, db, 'spark', 2);
    for (let collectedAt = 4; collectedAt <= 258; collectedAt += 1) {
      seedCorruptSample(hardware, db, 'spark', collectedAt);
    }
    const events: Array<Record<string, unknown>> = [];
    setLogSinkForTests((event) => events.push({ ...event }));
    try {
      const first = hardware.getHardwareMetrics({
        scope: 'target:spark',
        from: 2,
        to: 259,
        series: 'summary',
      });
      expect(first.series[0].points).toHaveLength(1);
      let malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(256);
      expect(malformed.every((event) => (
        (event.details as any).targetId === 'spark'
        && Number.isSafeInteger((event.details as any).collectedAt)
      ))).toBe(true);

      // A duplicate key remains deduplicated and does not move its FIFO
      // position.
      hardware.getHardwareMetrics({
        scope: 'target:spark',
        from: 2,
        to: 3,
        series: 'summary',
      });
      malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(256);

      // The 257th distinct key evicts the oldest (collectedAt = 2).
      seedCorruptSample(hardware, db, 'spark', 259);
      hardware.getHardwareMetrics({
        scope: 'target:spark',
        from: 259,
        to: 260,
        series: 'summary',
      });
      malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(257);
      expect((malformed.at(-1)!.details as any).collectedAt).toBe(259);

      hardware.getHardwareMetrics({
        scope: 'target:spark',
        from: 2,
        to: 3,
        series: 'summary',
      });
      malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(258);
      expect((malformed.at(-1)!.details as any).collectedAt).toBe(2);

      // An invalid SQL timestamp is reported as null rather than leaking the
      // database value or an exception message.
      seedCorruptSample(hardware, db, 'spark', 260);
      patchStoredSample(db, 'spark', 260, { collected_at: 260.5 });
      hardware.getHardwareStatus('target:spark', 1_000);
      malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed.some((event) => (event.details as any).collectedAt === null)).toBe(true);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('rejects inconsistent stored state, timestamps, and target ids', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    const { setLogSinkForTests } = await import('../src/logger');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({ sampledAt: 10_000 }));
    // Each row satisfies the SQL shape check but violates a semantic invariant
    // that is only enforceable while reconstructing the normalized snapshot.
    seedCorruptSample(hardware, db, 'spark', 30_000, { source_sampled_at: null });
    seedCorruptSample(hardware, db, 'spark', 40_000, { cpu_util_milli: null });
    seedCorruptSample(hardware, db, 'spark', 50_000, { state: 2 });
    seedCorruptSample(hardware, db, 'spark', 60_000, { state: 2, source_sampled_at: null });
    seedCorruptSample(hardware, db, 'spark', 70_000, { state: 2 });
    seedCorruptSample(hardware, db, 'spark', 80_000, { state: 0, source_sampled_at: 80_000 });
    db.prepare('INSERT OR IGNORE INTO hardware_collection_error_dim (code) VALUES (?)').run('unexpected');
    const unexpectedErrorKey = Number((db.prepare('SELECT error_key AS key FROM hardware_collection_error_dim WHERE code = ?')
      .get('unexpected') as { key: number }).key);
    seedCorruptSample(hardware, db, 'spark', 90_000, { collection_error_key: unexpectedErrorKey });
    seedCorruptSample(hardware, db, 'spark', 110_000, { state: 0, collection_error_key: unexpectedErrorKey });

    const events: Array<Record<string, unknown>> = [];
    setLogSinkForTests((event) => events.push({ ...event }));
    try {
      const status = hardware.getHardwareStatus('target:spark', 10_001);
      expect(status.targets[0]).toMatchObject({
        availability: 'fresh',
        collectedAt: 10_000,
        sourceSampledAt: 10_000,
        collectionState: 'ok',
        latestAttempt: {
          collectedAt: 10_000,
          state: 'ok',
          errorCode: null,
        },
        snapshot: { sampledAt: 10_000 },
      });

      const malformed = events.filter((event) => event.event === 'hardware.telemetry.malformed_row');
      expect(malformed).toHaveLength(8);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('keeps the previous valid snapshot when the newest stored row is corrupt', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      host: { bootId: 'boot-a', uptimeSeconds: 100 },
    }));
    seedCorruptSample(hardware, db, 'spark', 20_000);

    const refreshed = hardware.getHardwareStatus('target:spark', 20_001);
    expect(refreshed.targets[0].availability).toBe('fresh');
    expect(refreshed.targets[0].snapshot).toMatchObject({ host: { bootId: 'boot-a' } });
    expect(refreshed.targets[0].collectedAt).toBe(10_000);
    expect(refreshed.targets[0].latestAttempt).toEqual({
      collectedAt: 10_000,
      state: 'ok',
      errorCode: null,
    });

    seedCorruptSample(hardware, db, 'rebecca', 30_000);
    const onlyCorrupt = hardware.getHardwareStatus('target:rebecca', 30_001);
    expect(onlyCorrupt.targets[0].availability).toBe('unavailable');
    expect(onlyCorrupt.targets[0].snapshot).toBeNull();
  });

  it('preserves negative sensor ties, GPU precedence and full Realtime sensors after history projection', async () => {
    writeConfig(['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103']);
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const sensors = [
      { id: 'first', label: 'First', componentType: 'cpu', temperatureC: -10, warningC: null, criticalC: null },
      { id: 'second', label: 'Second', componentType: 'other', temperatureC: -10, warningC: null, criticalC: null },
      { id: 'unknown', label: 'Unknown', componentType: 'storage', temperatureC: null, warningC: null, criticalC: null },
    ];
    for (const [index, temperatureC] of [-20, -10, null].entries()) {
      hardware.storeHardwareAttemptForTests('spark', index * 15_000, temperatureC === null ? 'partial' : 'ok', snapshot({
        sampledAt: index * 15_000,
        temperatures: index === 2 ? sensors.map((sensor) => ({ ...sensor, temperatureC: null })) : sensors,
        accelerators: [{ ...(snapshot().accelerators as any[])[0], temperatureC }],
      }));
    }
    for (const mode of ['summary', 'targets', 'summary-and-targets']) {
      const history = hardware.getHardwareMetrics({ scope: 'target:spark', from: 0, to: 45_000, series: mode });
      expect(history.series[0].points.map((point) => point.metrics.temperature)).toEqual([
        { max: -10, source: { targetId: 'spark', targetLabel: 'Spark · worker', deviceId: 'first', deviceLabel: 'First' } },
        { max: -10, source: { targetId: 'spark', targetLabel: 'Spark · worker', deviceId: 'gpu-0', deviceLabel: 'GPU 0' } },
        { max: null, source: null },
      ]);
    }
    const status = hardware.getHardwareStatus('target:spark', 30_001);
    expect(status.targets[0].snapshot?.temperatures).toEqual(sensors.map((sensor) => ({ ...sensor, temperatureC: null })));
  });

  it('validates an unknown sensor before discarding it from the history-only projection', async () => {
    writeConfig(['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103']);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    hardware.storeHardwareAttemptForTests('spark', 1_000, 'ok', snapshot({
      temperatures: [{ id: 'unknown', label: 'Unknown', componentType: 'cpu', temperatureC: null, warningC: null, criticalC: null }],
    }));
    getDb().prepare("UPDATE hardware_temperature_dim SET label = '' WHERE temperature_id = 'unknown'").run();
    const history = hardware.getHardwareMetrics({ scope: 'target:spark', from: 0, to: 15_000, series: 'targets' });
    expect(history.series[0].points[0].collection.validSamples).toBe(0);
  });

  it('still rejects corruption in a colder sensor when identical readings are interned', async () => {
    writeConfig(['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103']);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    const readings = snapshot({ temperatures: [{ id: 'cold', label: 'Cold', componentType: 'cpu', temperatureC: 10, warningC: 70, criticalC: 90 }] });
    for (const at of [10_000, 20_000]) hardware.storeHardwareAttemptForTests('spark', at, 'ok', readings);
    getDb().prepare("UPDATE hardware_temperature_dim SET component_type = 99 WHERE temperature_id = 'cold'").run();
    const metrics = hardware.getHardwareMetrics({ scope: 'target:spark', from: 0, to: 30_000, series: 'targets' });
    expect(metrics.series[0].points.every((p: any) => p.collection.validSamples === 0)).toBe(true);
  });

  it('hydrates only individual pre-window boot candidates instead of rebuilding old resource history', async () => {
    writeConfig(['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103']);
    const hardware = await import('../src/hardwareMonitor');
    const storage = await import('../src/hardwareTelemetryStore');
    hardware.resetHardwareMonitorConfigForTests();
    for (let i = 1; i <= 130; i++) hardware.storeHardwareAttemptForTests('spark', i * 1000, 'ok', snapshot());
    hardware.storeHardwareAttemptForTests('spark', 150_000, 'ok', snapshot({ host: { bootId: 'boot-b', uptimeSeconds: 5 } }));
    const reads = vi.spyOn(storage, 'readHardwareRows');
    const headers = vi.spyOn(storage, 'readHardwareHeaders');
    try {
      const result = hardware.getHardwareMetrics({ scope: 'target:spark', from: 140_000, to: 160_000, series: 'targets' });
      expect(result.series[0].rebootMarkers).toEqual([{ at: 150_000, targetId: 'spark', cause: 'unknown' }]);
      const preWindow = reads.mock.calls.filter((call) => call[1] === 0);
      expect(preWindow.length).toBeGreaterThan(0);
      expect(preWindow.every((call) => call[4] !== undefined)).toBe(true);
      expect(headers.mock.calls.some((call) => call[4] === 64)).toBe(true);
    } finally { reads.mockRestore(); headers.mockRestore(); }
  });

  it('skips malformed pre-range rows when finding the last usable boot', async () => {
    const urls = ['http://127.0.0.1:8101', 'http://127.0.0.1:8102', 'http://127.0.0.1:8103'];
    writeConfig(urls);
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hardware.resetHardwareMonitorConfigForTests();
    const db = getDb();

    hardware.storeHardwareAttemptForTests('spark', 10_000, 'ok', snapshot({
      host: { bootId: 'boot-a', uptimeSeconds: 100 },
    }));
    seedCorruptSample(hardware, db, 'spark', 15_000);
    hardware.storeHardwareAttemptForTests('spark', 20_000, 'ok', snapshot({
      host: { bootId: 'boot-a', uptimeSeconds: 115 },
    }));
    seedCorruptSample(hardware, db, 'spark', 25_000);
    hardware.storeHardwareAttemptForTests('spark', 40_000, 'ok', snapshot({
      host: { bootId: 'boot-b', uptimeSeconds: 5 },
    }));

    const metrics = hardware.getHardwareMetrics({
      scope: 'target:spark',
      from: 30_000,
      to: 60_000,
      series: 'targets',
    });
    expect(metrics.series[0].rebootMarkers).toEqual([{
      at: 40_000,
      targetId: 'spark',
      cause: 'unknown',
    }]);
  });
});



describe('self-host endpoint views', () => {
  function writeEndpointConfig(bindings: Record<string, string[]> | null, origins: Record<string, string> = {}): void {
    const tokenFile = join(dataDir, 'endpoint-targets.token');
    writeFileSync(tokenFile, 'per-host-token\n', { mode: 0o600 });
    const endpointField = (name: string) => (bindings && bindings[name] ? { endpoints: bindings[name] } : {});
    writeFileSync(configPath, JSON.stringify({ "monitor": {
      groups: [
        { id: 'rebecca', label: 'Rebecca', kind: 'standalone' },
        { id: 'spark-cluster', label: 'Spark cluster', kind: 'cluster' },
      ],
      targets: [
        {
          id: 'rebecca',
          label: 'Rebecca',
          groupId: 'rebecca',
          baseUrl: origins.rebecca ?? 'http://127.0.0.1:8401',
          tokenFile,
          filesystems: ['/'],
          ...endpointField('rebecca'),
        },
        {
          id: 'spark',
          label: 'Spark · worker',
          groupId: 'spark-cluster',
          baseUrl: origins.spark ?? 'http://127.0.0.1:8402',
          tokenFile,
          filesystems: ['/'],
          ...endpointField('spark'),
        },
        {
          id: 'spark2',
          label: 'Spark 2 · head',
          groupId: 'spark-cluster',
          baseUrl: 'http://127.0.0.1:8403',
          tokenFile,
          filesystems: ['/'],
          ...endpointField('spark2'),
        },
      ],
    } }));
  }

  it('places real inference slots by stable binding, sharing one sample without leaking transports', async () => {
    const registry = await import('../src/selfHostEndpoints');
    const rebecca = registry.saveSelfHostEndpoint({ name: 'Rebecca engine', baseUrl: 'http://rebecca.test/v1', apiKey: 'engine-key' });
    const dual = registry.saveSelfHostEndpoint({ name: 'Dual engine', baseUrl: 'http://dual.test/v1', enabled: false });
    writeEndpointConfig({ rebecca: [rebecca.id], spark: [dual.id], spark2: [dual.id] });
    const hardware = await import('../src/hardwareMonitor');
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer engine-key');
      return new Response(JSON.stringify(String(url).endsWith('/metrics')
        ? { version: 1, backend: 'strata', sampled_at: new Date(1000).toISOString(), phase: 'decoding',
          running: 1, running_basis: 'solo-state', queued: 2, capacity: 1,
          decode: { tokens_per_second: 60, peak_60_seconds: 70, basis: 'sliding-window', measured_at: new Date(1000).toISOString() },
          prefill: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null } }
        : { data: [] }));
    });
    await hardware.sampleInferenceTelemetry({ fetch: fetcher, now: () => 1000 });
    const status = hardware.getHardwareStatus('fleet', 1000);
    expect(status.targets[0].inferenceSlots).toMatchObject([{ endpointId: rebecca.id, backend: 'strata', running: 1, queued: 2 }]);
    for (const target of status.targets.slice(1)) {
      expect(target.inferenceSlots).toMatchObject([{ endpointId: dual.id, targetIds: ['spark', 'spark2'], state: 'disabled' }]);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(status)).not.toMatch(/engine-key|rebecca.test|dual.test|per-host-token/);
    expect(hardware.getHardwareStatus('target:spark2', 1000).targets[0].inferenceSlots).toEqual(status.targets[2].inferenceSlots);
    registry.saveSelfHostEndpoint({ id: dual.id, enabled: true });
    await hardware.sampleInferenceTelemetry({ fetch: vi.fn(async () => new Response(JSON.stringify({
      version: 1, backend: 'strata', sampled_at: new Date(6000).toISOString(), phase: 'idle',
      running: 0, running_basis: 'solo-state', queued: 0, capacity: 1,
      decode: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null },
      prefill: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null },
    }))), now: () => 6000 });
    expect(hardware.getHardwareStatus('fleet', 6000).targets.slice(1).map((t) => t.inferenceSlots[0].sampledAt)).toEqual([6000, 6000]);
    registry.deleteSelfHostEndpoint(dual.id);
    expect(hardware.getHardwareStatus('fleet', 6000).targets[1].inferenceSlots).toEqual([]);
  });

  it('automatically binds a completed Compat enrollment to its matching monitor origin across views and sampling', async () => {
    const { getDb } = await import('../src/db');
    const { saveSelfHostEndpoint } = await import('../src/selfHostEndpoints');
    const hardware = await import('../src/hardwareMonitor');
    const id = '11111111-1111-4111-8111-111111111111';
    const endpointId = `device-compat:${id}`;
    const origin = 'http://100.64.0.3:8192';
    writeEndpointConfig({ rebecca: ['deleted-endpoint'] }, { rebecca: origin });
    saveSelfHostEndpoint({ name: 'Ordinary endpoint on the same host', baseUrl: origin });
    expect(hardware.getHardwareTopology().endpoints).toEqual([]);

    const db = getDb();
    db.prepare('INSERT INTO self_host_endpoints (id,name,base_url,api_key,created_at,updated_at) VALUES (?,?,?,?,?,?)')
      .run(endpointId, 'Rebecca Compat', origin, 'private-compat-token', 100, 100);
    expect(hardware.getHardwareTopology().endpoints).toEqual([]);
    db.prepare('INSERT INTO device_compat_enrollments (id,token_hash,created_at,used_at) VALUES (?,?,?,?)')
      .run(id, 'test-install-hash', 100, 200);
    expect(hardware.getHardwareTopology().endpoints).toEqual([
      { id: endpointId, name: 'Rebecca Compat', enabled: true, targetIds: ['rebecca'] },
    ]);
    const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).endsWith('/metrics')
      ? { version: 1, backend: 'strata', sampled_at: new Date(1000).toISOString(), phase: 'idle', running: 0,
        running_basis: 'solo-state', queued: 0, capacity: 1,
        decode: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null },
        prefill: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null } }
      : { data: [] })));
    await hardware.sampleInferenceTelemetry({ fetch: fetcher, now: () => 1000 });
    const view = hardware.getHardwareStatus(`endpoint:${endpointId}`, 1000);
    expect(view.targets).toMatchObject([{ id: 'rebecca', inferenceSlots: [{ endpointId, state: 'fresh' }] }]);
    expect(JSON.stringify(view)).not.toMatch(/private-compat-token|100\.64\.0\.3/);
    expect(fetcher).toHaveBeenCalledTimes(2);

    writeEndpointConfig(null, { rebecca: origin, spark: origin });
    hardware.resetHardwareMonitorConfigForTests();
    expect(hardware.getHardwareTopology().endpoints).toEqual([]);
    writeEndpointConfig({ rebecca: [endpointId] });
    hardware.resetHardwareMonitorConfigForTests();
    expect(hardware.getHardwareTopology().endpoints[0].targetIds).toEqual(['rebecca']);
    writeEndpointConfig(null, { rebecca: origin });
    hardware.resetHardwareMonitorConfigForTests();
    db.prepare('DELETE FROM device_compat_enrollments WHERE id=?').run(id);
    expect(hardware.getHardwareTopology().endpoints).toEqual([]);
    expect(hardware.getHardwareStatus('target:rebecca').targets[0].inferenceSlots).toEqual([]);
  });

  it('resolves an endpoint bound to two targets in different groups under endpoint:<id>', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const endpoint = endpoints.saveSelfHostEndpoint({
      name: 'Spark vLLM',
      baseUrl: 'http://10.66.77.88:8888',
      apiKey: 'sk-endpoint-secret',
    });
    writeEndpointConfig({ rebecca: [endpoint.id], spark: [endpoint.id] });
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    expect(hardware.getHardwareTopology().endpoints).toEqual([{
      id: endpoint.id,
      name: 'Spark vLLM',
      enabled: true,
      targetIds: ['rebecca', 'spark'],
    }]);

    const status = hardware.getHardwareStatus(`endpoint:${endpoint.id}`);
    expect(status.scope).toMatchObject({
      id: `endpoint:${endpoint.id}`,
      kind: 'endpoint',
      label: 'Spark vLLM',
    });
    expect(status.coverage).toMatchObject({ selectedTargets: 2 });
    expect(status.targets.map((target) => target.id)).toEqual(['rebecca', 'spark']);

    const metrics = hardware.getHardwareMetrics({
      scope: `endpoint:${endpoint.id}`,
      from: 30_000,
      to: 60_000,
      series: 'targets',
    });
    expect(metrics.scope).toMatchObject({ id: `endpoint:${endpoint.id}`, kind: 'endpoint' });
    expect(metrics.series.map((series) => series.id)).toEqual(['target:rebecca', 'target:spark']);
    expect(metrics.rangeSummary.energy.selectedTargets).toBe(2);
  });

  it('returns invalid_scope for unknown endpoint ids and empty results for disabled or unbound endpoints', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const disabled = endpoints.saveSelfHostEndpoint({
      name: 'Offline endpoint',
      baseUrl: 'http://10.66.77.89:8888',
      enabled: false,
    });
    const loose = endpoints.saveSelfHostEndpoint({
      name: 'Unbound endpoint',
      baseUrl: 'http://10.66.77.90:8888',
    });
    writeEndpointConfig({ spark: [disabled.id] });
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();

    // The bound-but-disabled endpoint keeps a view; the unbound one does not.
    expect(hardware.getHardwareTopology().endpoints).toEqual([{
      id: disabled.id,
      name: 'Offline endpoint',
      enabled: false,
      targetIds: ['spark'],
    }]);

    let thrown: unknown = null;
    try {
      hardware.getHardwareStatus('endpoint:ghost');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(hardware.HardwareMonitorValidationError);
    expect((thrown as hardware.HardwareMonitorValidationError).code).toBe('invalid_scope');

    // A disabled endpoint still resolves its bound targets; only the Admin
    // tab is withheld. The unbound endpoint resolves to an empty target set.
    const disabledStatus = hardware.getHardwareStatus(`endpoint:${disabled.id}`);
    expect(disabledStatus.scope).toMatchObject({ id: `endpoint:${disabled.id}`, kind: 'endpoint' });
    expect(disabledStatus.coverage).toMatchObject({ reportingTargets: 0, selectedTargets: 1 });
    expect(disabledStatus.targets.map((target) => target.id)).toEqual(['spark']);

    const unboundStatus = hardware.getHardwareStatus(`endpoint:${loose.id}`);
    expect(unboundStatus.coverage).toMatchObject({ reportingTargets: 0, selectedTargets: 0 });
    expect(unboundStatus.targets).toEqual([]);
    expect(unboundStatus.summary.availability.selectedTargets).toBe(0);

    const history = hardware.getHardwareMetrics({
      scope: `endpoint:${loose.id}`,
      from: 30_000,
      to: 60_000,
      series: 'summary-and-targets',
    });
    expect(history.scope).toMatchObject({ id: `endpoint:${loose.id}`, kind: 'endpoint' });
    expect(history.rangeSummary.energy.selectedTargets).toBe(0);
    expect(history.series).toHaveLength(1);
    expect(history.series[0].points.every((point) => point.metrics.gpu.mean === null)).toBe(true);
  });

  it('fails configuration parsing on malformed endpoints entries but tolerates dangling binding ids', async () => {
    const hardware = await import('../src/hardwareMonitor');
    writeEndpointConfig({ rebecca: ['Bad_ID'] });
    hardware.resetHardwareMonitorConfigForTests();
    expect(() => hardware.getHardwareTopology()).toThrow(/targets\[0\]\.endpoints\[0\] is invalid/i);

    const nine = Array.from({ length: 9 }, (_, index) => `ep-${index}`);
    writeEndpointConfig({ rebecca: nine });
    hardware.resetHardwareMonitorConfigForTests();
    expect(() => hardware.getHardwareTopology()).toThrow(/at most eight/i);

    writeEndpointConfig({ rebecca: ['dupe', 'dupe'] });
    hardware.resetHardwareMonitorConfigForTests();
    expect(() => hardware.getHardwareTopology()).toThrow(/duplicate/i);

    // A binding whose endpoint no longer exists is tolerated: the config
    // stays valid, no view is produced, and the bound target keeps working.
    writeEndpointConfig({ spark: ['ghost-gone'] });
    hardware.resetHardwareMonitorConfigForTests();
    const topology = hardware.getHardwareTopology();
    expect(topology.enabled).toBe(true);
    expect(topology.endpoints).toEqual([]);
    const status = hardware.getHardwareStatus('target:spark');
    expect(status.coverage).toMatchObject({ selectedTargets: 1 });
  });

  it('exposes endpoint id, name, enabled flag, and target ids without URLs or keys', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const first = endpoints.saveSelfHostEndpoint({
      name: 'Primary vLLM',
      baseUrl: 'http://10.66.77.88:8888',
      apiKey: 'sk-key-one',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = endpoints.saveSelfHostEndpoint({
      name: 'Secondary vLLM',
      baseUrl: 'http://10.66.77.99:9999',
      apiKey: 'sk-key-two',
    });
    writeEndpointConfig({ rebecca: [first.id], spark: [first.id], spark2: [second.id] });
    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    const topology = hardware.getHardwareTopology();
    expect(topology.endpoints).toEqual([
      { id: first.id, name: 'Primary vLLM', enabled: true, targetIds: ['rebecca', 'spark'] },
      { id: second.id, name: 'Secondary vLLM', enabled: true, targetIds: ['spark2'] },
    ]);
    const text = JSON.stringify(topology);
    expect(text).not.toContain('10.66.77.88');
    expect(text).not.toContain('10.66.77.99');
    expect(text).not.toContain('sk-key-one');
    expect(text).not.toContain('sk-key-two');
  });
});
