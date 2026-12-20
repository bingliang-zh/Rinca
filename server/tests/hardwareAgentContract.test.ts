import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromJson } from '@bufbuild/protobuf';
import { createValidator } from '@bufbuild/protovalidate';
import { afterAll, describe, expect, it } from 'vitest';
import {
  GetSnapshotResponseSchema,
  MemoryArchitecture,
  TemperatureComponent,
  type Snapshot,
} from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { removeAgentFixtures, writeAgentFixture } from './helpers/agentFixture';
import { buildGoAgent, removeAgentDirs, startGoAgent } from './helpers/goAgent';

// Cross-language contract gate. The real Go agent binary is built, started
// against a synthetic host fixture, and polled on the Connect route the Hub
// uses; the bytes it answers are decoded and validated against the shared
// contract. This is what catches the class of defect where the agent and the
// Hub each pass their own tests but disagree on the wire. The fixture makes the
// run deterministic on any machine.
const token = 'contract-gate-token';
const validator = createValidator();
const binary = buildGoAgent('hardware-monitor-agent', './cmd/hardware-monitor-agent');

afterAll(() => {
  removeAgentFixtures();
  removeAgentDirs();
});

async function pollConnect(base: string, authorized = true) {
  return fetch(`${base}/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot`, {
    method: 'POST',
    headers: {
      ...(authorized ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
}

describe('Go hardware agent against the shared contract', () => {
  it('serves a fixture host that satisfies the contract', async () => {
    const base = await startGoAgent(binary, { HARDWARE_AGENT_TOKEN: token, HARDWARE_AGENT_ROOTFS: writeAgentFixture(mkdtempSync(join(tmpdir(), 'hub-agent-fixture-'))) });
    const response = await pollConnect(base);
    expect(response.status).toBe(200);
    const envelope: any = await response.json();
    const message = fromJson(GetSnapshotResponseSchema, envelope);
    expect(() => validator.validate(GetSnapshotResponseSchema, message)).not.toThrow();

    // Values the Hub stores and charts, asserted through the contract.
    const snapshot = message.snapshot as Snapshot;
    expect(snapshot.version).toBe(1);
    expect(snapshot.host.bootId).toBe('11111111-2222-3333-4444-555555555555');
    expect(snapshot.cpu.logicalCores).toBe(4);
    expect(snapshot.cpu.load1).toBeCloseTo(1.2);
    expect(snapshot.memory.architecture).toBe(MemoryArchitecture.HOST_ONLY);
    expect(snapshot.memory.usedBytes).toBe(536870912);
    expect(Number.isInteger(snapshot.memory.totalBytes)).toBe(true);
    expect(snapshot.filesystems.map((item: any) => item.mountPoint)).toEqual(['/mnt/data']);
    expect(snapshot.filesystems[0].id).toBe('block:8:1');
    expect(snapshot.temperatures[0]).toMatchObject({
      componentType: TemperatureComponent.CPU, temperatureC: 45, warningC: 100,
    });
  }, 180_000);

  it('rejects an unauthenticated request', async () => {
    const base = await startGoAgent(binary, { HARDWARE_AGENT_TOKEN: token, HARDWARE_AGENT_ROOTFS: writeAgentFixture(mkdtempSync(join(tmpdir(), 'hub-agent-fixture-'))) });
    expect((await pollConnect(base, false)).status).toBe(401);
  }, 180_000);
});
