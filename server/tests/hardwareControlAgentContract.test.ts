import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromJson } from '@bufbuild/protobuf';
import { createValidator } from '@bufbuild/protovalidate';
import { afterAll, describe, expect, it } from 'vitest';
import { GetStatusResponseSchema } from '@hub/proto/gen/hub/hardware/control/v1/control_pb';
import { buildGoAgent, removeAgentDirs, startGoAgent } from './helpers/goAgent';
import { FIXTURE_TOKEN as token, removeControlFixtures, startHealthServer, writeControlFixture, type ControlOptions } from './helpers/controlFixture';

// Cross-language contract gate for the mode controller. The real Go agent is
// built, started against a stand-in host, and read on the Connect route the Hub
// proxy uses; the bytes it answers are decoded and validated against the shared
// contract and asserted value by value. Without this the agent and the Hub can
// each pass their own tests while disagreeing on the wire, and the disagreement
// only surfaces as a control panel that reports "unknown".
const validator = createValidator();
const binary = buildGoAgent('hardware-control-agent', './cmd/hardware-control-agent');
const servers: Array<{ close: () => Promise<void> }> = [];

afterAll(async () => {
  for (const server of servers) await server.close();
  removeControlFixtures();
  removeAgentDirs();
});

/** Starts the agent as it runs on a host: env file contents plus the endpoints it
 *  controls, which here point at stubs in a temporary directory. */
async function startAgent(options: Parameters<typeof writeControlFixture>[1], role: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'hub-control-contract-'));
  const fixture = writeControlFixture(dir, options);
  const health = await startHealthServer(() => options.strata !== false || options.basalt === true);
  servers.push(health);
  return startGoAgent(binary, {
    HARDWARE_CONTROL_ROLE: role,
    HARDWARE_CONTROL_TOKEN_FILE: fixture.tokenPath,
    HARDWARE_CONTROL_STATE_FILE: fixture.statePath,
    HARDWARE_CONTROL_BIND: '127.0.0.1',
    ...fixture.env(),
    HARDWARE_CONTROL_HEALTH_URL: health.url,
  });
}

async function connectStatus(base: string, authorized = true) {
  return fetch(`${base}/hub.hardware.control.v1.HardwareControlService/GetStatus`, {
    method: 'POST',
    headers: {
      ...(authorized ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
}

describe('Go hardware control agent against the shared contract', () => {
  it('reports a basalt hybrid host through the contract', async () => {
    const base = await startAgent({ reserve: 12288, comfy: true, strata: false, basalt: true }, 'rebecca');
    const response = await connectStatus(base);
    expect(response.status).toBe(200);
    const envelope: any = await response.json();
    const message = fromJson(GetStatusResponseSchema, envelope);
    expect(() => validator.validate(GetStatusResponseSchema, message)).not.toThrow();
    expect(envelope).toMatchObject({
      role: 'CONTROLLER_ROLE_REBECCA',
      observed: {
        // The Basalt hybrid has no legacy enum; the zero value is omitted on
        // the wire and the Basalt profile reads no reserve from Strata's file.
        modeId: 'basalt-comfyui',
        classification: 'MODE_CLASSIFICATION_SINGLE_PROFILE',
        ready: true,
        services: { comfyui: 'SERVICE_STATE_ACTIVE', basalt: 'SERVICE_STATE_READY' },
      },
    });
    // Nothing has run yet, so the key stays absent rather than half-specified.
    expect(envelope.operation).toBeUndefined();
  }, 180_000);

  it('never presents an unreadable host as a profile', async () => {
    const base = await startAgent({ reserve: 12288, comfy: true, strata: true }, 'rebecca');
    const envelope: any = await (await connectStatus(base)).json();
    const message = fromJson(GetStatusResponseSchema, envelope);
    expect(() => validator.validate(GetStatusResponseSchema, message)).not.toThrow();
    // Ready reports the inference server's health, which is independent of
    // whether the host is running exactly one profile.
    expect(envelope.observed).toMatchObject({
      classification: 'MODE_CLASSIFICATION_MIXED',
      ready: true,
      services: { comfyui: 'SERVICE_STATE_ACTIVE', strata: 'SERVICE_STATE_READY' },
    });
    // A mixed host has no active profile: the field stays at its default and
    // is omitted from the answer entirely.
    expect(envelope.observed.mode).toBeUndefined();
    expect(envelope.observed.modeId).toBeUndefined();
  }, 180_000);

  it('classifies Spark units through the same contract', async () => {
    const base = await startAgent({ units: ['tensorfold-glm53.service'] }, 'spark-head');
    const envelope: any = await (await connectStatus(base)).json();
    const message = fromJson(GetStatusResponseSchema, envelope);
    expect(() => validator.validate(GetStatusResponseSchema, message)).not.toThrow();
    expect(envelope).toMatchObject({
      role: 'CONTROLLER_ROLE_SPARK_HEAD',
      observed: {
        mode: 'HARDWARE_MODE_MINER_GLM',
        modeId: 'glm',
        classification: 'MODE_CLASSIFICATION_SINGLE_PROFILE',
        ready: true,
        services: {
          'tensorfold-glm53.service': 'SERVICE_STATE_ACTIVE',
          'tensorfold-dsv41.service': 'SERVICE_STATE_INACTIVE',
        },
      },
    });
    expect(envelope.observed.reserveMib).toBeUndefined();
  }, 180_000);

  it('rejects an unauthenticated request', async () => {
    const base = await startAgent({ reserve: 65536, comfy: true }, 'rebecca');
    expect((await connectStatus(base, false)).status).toBe(401);
  }, 180_000);
});
