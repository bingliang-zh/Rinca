import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGoAgent, removeAgentDirs, startGoAgent, stopAgents } from './helpers/goAgent';
import { removeControlFixtures, startHealthServer, writeControlFixture, type ControlFixture, type ControlOptions } from './helpers/controlFixture';

// End-to-end migration gate: the deployed Hub proxy code talks to the real Go
// control agent. Passing this means a host can be upgraded to the Go agent
// without a Hub release, which is the point of keeping the legacy encoding
// byte-compatible. It also proves a real switch works when started through the
// Hub, because the reserve, the container, and the operation record have to move
// together for the observed profile to change.
const binary = buildGoAgent('hardware-control-agent', './cmd/hardware-control-agent');
const healths: Array<{ close: () => Promise<void> }> = [];

interface ThroughHub {
  base: string;
  fixture: ControlFixture;
}

/** Runs the agent as a host would and points the Hub's control config at it. */
async function hubAgainst(options: ControlOptions): Promise<ThroughHub> {
  const dir = mkdtempSync(join(tmpdir(), 'hub-control-e2e-'));
  const fixture = writeControlFixture(dir, options);
  const health = await startHealthServer(() => options.strata !== false || options.basalt === true);
  healths.push(health);
  const base = await startGoAgent(binary, {
    HARDWARE_CONTROL_ROLE: 'rebecca',
    HARDWARE_CONTROL_TOKEN_FILE: fixture.tokenPath,
    HARDWARE_CONTROL_STATE_FILE: fixture.statePath,
    ...fixture.env(),
    HARDWARE_CONTROL_HEALTH_URL: health.url,
  });
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ "control": {
    targets: [{ id: 'rebecca', baseUrl: base, tokenFile: fixture.tokenPath }],
  } }));
  process.env.HARDWARE_CONTROL_CONFIG_FILE = configPath;
  return { base, fixture };
}

async function control() {
  const module = await import('../src/hardwareControl');
  module.resetHardwareControlConfigForTests();
  return module;
}

/** Waits for the agent to close the operation it started. */
async function settled(target: string) {
  const module = await control();
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const status = await module.getHardwareControlStatus();
    const entry = status.targets.find((item) => item.targetId === target)!;
    if (entry.operation && entry.operation.state !== 'pending') return entry;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the ${target} operation never finished`);
}

beforeEach(() => {
  process.env.AI_PROXY_HUB_DATA_DIR = mkdtempSync(join(tmpdir(), 'hub-control-data-'));
  vi.resetModules();
});

afterAll(() => {
  removeControlFixtures();
  removeAgentDirs();
});

afterEach(async () => {
  for (const health of healths) await health.close();
  healths.length = 0;
  stopAgents();
  delete process.env.HARDWARE_CONTROL_CONFIG_FILE;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
});

describe('the deployed Hub control proxy against the Go agent', () => {
  it('reads the observed profile through the Hub validator', async () => {
    await hubAgainst({ reserve: 12288, comfy: true, strata: false, basalt: true });
    const status = await (await control()).getHardwareControlStatus();
    expect(status.enabled).toBe(true);
    const [target] = status.targets;
    expect(target).toMatchObject({
      targetId: 'rebecca', label: 'Rebecca', enabled: true,
      observedMode: 'basalt-comfyui', ready: true, errorCode: null,
      services: { comfyui: 'active', basalt: 'ready' },
    });
    expect(target.operation).toBeNull();
  }, 180_000);

  it('switches profiles through the Hub and observes the new profile', async () => {
    const { fixture } = await hubAgainst({ reserve: 12288, comfy: true, strata: false, basalt: true });
    const module = await control();

    const accepted = await module.startHardwareControlOperation('rebecca', 'strata');
    expect(accepted).toMatchObject({ state: 'pending', phase: 'queued', mode: 'strata' });

    const done = await settled('rebecca');
    expect(done.operation).toMatchObject({ state: 'complete', phase: 'verified', mode: 'strata' });
    expect(done.errorCode).toBeNull();

    // The host really moved: the container stopped, Basalt retired, and the
    // inference service restarted to read the reserve it kept.
    expect(fixture.reserve()).toBe(12288);
    expect(fixture.comfyRunning()).toBe(false);
    expect(fixture.calls().some((line) => line.includes('stop basalt.service'))).toBe(true);
    expect(fixture.calls().some((line) => line.includes('restart strata.service'))).toBe(true);
    const observed = await (await control()).getHardwareControlStatus();
    expect(observed.targets[0]).toMatchObject({ observedMode: 'strata', ready: true });

    // Asking for the profile already running is a no-op the Hub reports as such.
    expect(await module.startHardwareControlOperation('rebecca', 'strata'))
      .toMatchObject({ state: 'complete', phase: 'already-active' });
  }, 180_000);

  it('reports a busy host as a conflict the Admin UI can show', async () => {
    await hubAgainst({ reserve: 65536, comfy: true, strata: true });
    const module = await control();
    await module.startHardwareControlOperation('rebecca', 'strata');
    await expect(module.startHardwareControlOperation('rebecca', 'basalt-comfyui'))
      .rejects.toMatchObject({ statusCode: 409, message: 'operation_pending' });
  }, 180_000);

  it('rejects a profile the target does not offer', async () => {
    await hubAgainst({ reserve: 65536, comfy: true, strata: true });
    await expect((await control()).startHardwareControlOperation('rebecca', 'glm'))
      .rejects.toMatchObject({ statusCode: 400, message: 'hardware_control_mode_invalid' });
  }, 180_000);

  it('degrades to a safe error code when the agent is unreachable', async () => {
    await hubAgainst({ reserve: 65536, comfy: true, strata: true });
    stopAgents();
    const status = await (await control()).getHardwareControlStatus();
    const [target] = status.targets;
    expect(target.observedMode).toBeNull();
    expect(target.ready).toBe(false);
    expect(target.errorCode).toMatch(/^hardware_control_/);
  }, 180_000);
});
