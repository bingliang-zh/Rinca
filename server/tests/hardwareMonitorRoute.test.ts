import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let configPathForMock = '';
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fixed = '/run/hardware-control/config.json';
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) =>
      (path === fixed && configPathForMock.includes('missing-hardware.json')) || fs.existsSync(path === fixed ? configPathForMock : path),
    readFileSync: ((path: Parameters<typeof fs.readFileSync>[0], ...args: any[]) =>
      (fs.readFileSync as any)(path === fixed ? configPathForMock : path, ...args)) as typeof fs.readFileSync,
  };
});

let dataDir: string;
let hub: Server | null = null;
let hubUrl = '';

function snapshot(sampledAt: number): Record<string, unknown> {
  return {
    version: 1,
    sampledAt,
    host: { bootId: 'boot-a', uptimeSeconds: 60 },
    cpu: { logicalCores: 10, utilizationPercent: 40, load1: 4, load5: 3, load15: 2 },
    memory: { architecture: 'host-only', usedBytes: 40, totalBytes: 100 },
    filesystems: [{ id: 'root', label: '/', mountPoint: '/', usedBytes: 60, totalBytes: 100 }],
    accelerators: [],
    temperatures: [],
    errors: [],
  };
}

function targetKey(db: any, targetId: string): number {
  return Number((db.prepare('SELECT target_key AS key FROM hardware_target_dim WHERE target_id = ?')
    .get(targetId) as { key: number }).key);
}

function patchStoredSample(db: any, targetId: string, collectedAt: number, fields: Record<string, unknown>): void {
  const assignments = Object.keys(fields).map((field) => `${field} = ?`).join(', ');
  db.prepare(`UPDATE hardware_sample SET ${assignments} WHERE target_key = ? AND collected_at = ?`)
    .run(...Object.values(fields), targetKey(db, targetId), collectedAt);
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  return `http://127.0.0.1:${address.port}`;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-hardware-route-'));
  const tokenFile = join(dataDir, 'agent.token');
  const configFile = join(dataDir, 'hardware.json');
  writeFileSync(tokenFile, 'do-not-leak');
  writeFileSync(configFile, JSON.stringify({ "monitor": {
    groups: [{ id: 'spark-cluster', label: 'Spark cluster', kind: 'cluster' }],
    targets: [{
      id: 'spark',
      label: 'Spark',
      groupId: 'spark-cluster',
      baseUrl: 'http://127.0.0.1:8191',
      tokenFile,
      filesystems: ['/'],
    }],
  } }));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  configPathForMock = configFile;
  process.env.TRUSTED_LAN_MODE = '1';
  vi.resetModules();
});

afterEach(async () => {
  if (hub) await new Promise<void>((resolve) => hub!.close(() => resolve()));
  hub = null;
  try {
    const hardware = await import('../src/hardwareMonitor');
    hardware.stopHardwareMonitorSamplerForTests();
  } catch {
    // Ignore implementation import failure during the initial red run.
  }
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Ignore cleanup import failures.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  configPathForMock = '';
  delete process.env.TRUSTED_LAN_MODE;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Hardware Monitor Admin routes', () => {
  it('requires selector validation, returns no-store, and never exposes agent secrets', async () => {
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);

    const topology = await fetch(`${hubUrl}/admin/api/hardware/topology`);
    expect(topology.status).toBe(200);
    expect(topology.headers.get('cache-control')).toBe('no-store');
    const bodyText = await topology.text();
    expect(bodyText).toContain('Spark cluster');
    expect(bodyText).not.toContain('127.0.0.1');
    expect(bodyText).not.toContain('do-not-leak');
    expect(bodyText).not.toContain('.token');

    const status = await fetch(`${hubUrl}/admin/api/hardware/status?scope=unknown`);
    expect(status.status).toBe(400);
    await expect(status.json()).resolves.toMatchObject({
      error: { code: 'invalid_scope' },
    });

    const metrics = await fetch(`${hubUrl}/admin/api/hardware/metrics?scope=fleet&from=20&to=10&series=summary`);
    expect(metrics.status).toBe(400);
    expect(metrics.headers.get('cache-control')).toBe('no-store');
    await expect(metrics.json()).resolves.toMatchObject({
      error: { code: 'invalid_range' },
    });
  });

  it('sanitizes configuration failures instead of returning filesystem paths', async () => {
    const secretPath = join(dataDir, 'private', 'missing-hardware.json');
    configPathForMock = secretPath;
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);

    const response = await fetch(`${hubUrl}/admin/api/hardware/topology`);
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain('hardware_monitor_unavailable');
    expect(body).not.toContain(secretPath);
    expect(body).not.toContain(dataDir);
  });

  it('serves history and status when stored telemetry rows are malformed', async () => {
    const { createApp } = await import('../src/server');
    const hardware = await import('../src/hardwareMonitor');
    const { getDb } = await import('../src/db');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const base = 1_800_000_000_000;
    const db = getDb();
    hardware.storeHardwareAttemptForTests('spark', base, 'ok', snapshot(base));
    patchStoredSample(db, 'spark', base, { memory_architecture: 99 });
    hardware.storeHardwareAttemptForTests('spark', base + 15_000, 'ok', snapshot(base + 15_000));
    patchStoredSample(db, 'spark', base + 15_000, { payload_version: 2 });
    hardware.storeHardwareAttemptForTests('spark', base + 30_000, 'ok', snapshot(base + 30_000));

    const metricsResponse = await fetch(
      `${hubUrl}/admin/api/hardware/metrics?scope=fleet&from=${base}&to=${base + 60_000}&series=summary`,
    );
    expect(metricsResponse.status).toBe(200);
    const metricsText = await metricsResponse.text();
    const metrics = JSON.parse(metricsText);
    expect(metrics.series[0].points[2].collection.reportingTargets).toBe(1);

    // Re-reading the same sparse range is deterministic even after the
    // malformed-row diagnostics have been deduplicated.
    const repeatedMetrics = await fetch(
      `${hubUrl}/admin/api/hardware/metrics?scope=fleet&from=${base}&to=${base + 60_000}&series=summary`,
    );
    expect(repeatedMetrics.status).toBe(200);
    await expect(repeatedMetrics.json()).resolves.toEqual(metrics);

    const statusResponse = await fetch(`${hubUrl}/admin/api/hardware/status?scope=fleet`);
    expect(statusResponse.status).toBe(200);
    const status = JSON.parse(await statusResponse.text());
    expect(status.targets[0].id).toBe('spark');
    expect(status.targets[0].snapshot).toMatchObject({ host: { bootId: 'boot-a' } });
  });
});
