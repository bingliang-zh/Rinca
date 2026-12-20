import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeAgentFixtures, writeAgentFixture } from './helpers/agentFixture';
import { buildGoAgent, removeAgentDirs, startGoAgent } from './helpers/goAgent';

// End-to-end migration gate: the deployed Hub polling code talks to the real Go
// agent binary. Passing this means a host can be upgraded to the Go agent
// without touching the Hub, which is the whole point of keeping the legacy
// encoding byte-compatible.
const token = 'hub-poll-token';
let dataDir: string;
let configPath: string;
let fixture: string;

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fixed = '/run/hardware-control/config.json';
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) => fs.existsSync(path === fixed ? configPath : path),
    readFileSync: ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) =>
      (fs.readFileSync as (...a: unknown[]) => unknown)(path === fixed ? configPath : path, ...args)) as typeof fs.readFileSync,
  };
});

const binary = buildGoAgent('hardware-monitor-agent', './cmd/hardware-monitor-agent');

function startAgent(): Promise<string> {
  return startGoAgent(binary, { HARDWARE_AGENT_TOKEN: token, HARDWARE_AGENT_ROOTFS: fixture });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'hub-poll-data-'));
  configPath = join(dataDir, 'hardware.json');
  fixture = writeAgentFixture(mkdtempSync(join(tmpdir(), 'hub-poll-fixture-')));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterAll(() => {
  removeAgentFixtures();
  removeAgentDirs();
});

afterEach(async () => {
  try {
    const hardware = await import('../src/hardwareMonitor');
    hardware.stopHardwareMonitorSamplerForTests();
  } catch {
    // The sampler may never have started.
  }
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // The database may never have opened.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(fixture, { recursive: true, force: true });
});

describe('the deployed Hub poller against the Go agent', () => {
  it('stores a fresh sample from the agent without Hub changes', async () => {
    const base = await startAgent();
    const tokenFile = join(dataDir, 'target.token');
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    writeFileSync(configPath, JSON.stringify({ "monitor": {
      groups: [{ id: 'rebecca', label: 'Rebecca', kind: 'standalone' }],
      targets: [{
        id: 'rebecca',
        label: 'Rebecca',
        groupId: 'rebecca',
        baseUrl: base,
        tokenFile,
        filesystems: ['/mnt/data'],
      }],
    } }));

    const hardware = await import('../src/hardwareMonitor');
    hardware.resetHardwareMonitorConfigForTests();
    await hardware.sampleHardwareTelemetry({ now: () => 20_000 });

    const status = hardware.getHardwareStatus('fleet', 20_001);
    expect(status.coverage).toMatchObject({ reportingTargets: 1, selectedTargets: 1, state: 'complete' });
    const [target] = status.targets as unknown as Array<Record<string, any>>;
    expect(target.availability).toBe('fresh');
    expect(target.collectionState).toBe('partial');
    // A first sample cannot know CPU utilization, so the agent reports the
    // warm-up error and the Hub records the poll as partial, not failed.
    expect(target.safeErrorCode).toBeNull();
    expect(target.snapshot).toMatchObject({
      version: 1,
      host: { bootId: '11111111-2222-3333-4444-555555555555', uptimeSeconds: 3600.5 },
      cpu: { logicalCores: 4, utilizationPercent: null, load1: 1.2, load5: 0.9, load15: 0.6 },
      memory: { architecture: 'host-only', usedBytes: 536870912, totalBytes: 1073741824 },
    });
    // The configured mount survives both the agent filter and the Hub filter.
    expect(target.snapshot.filesystems.map((item: any) => item.mountPoint)).toEqual(['/mnt/data']);
    expect(target.snapshot.temperatures[0]).toMatchObject({
      componentType: 'cpu', temperatureC: 45, warningC: 100,
    });
    expect(status.summary.load).toMatchObject({ load1: 1.2, logicalCores: 4 });
    expect(status.summary.memory).toMatchObject({ usedBytes: 536870912, totalBytes: 1073741824 });
  }, 180_000);
});
