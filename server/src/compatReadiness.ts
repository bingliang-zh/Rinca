import { GetStatusResponseSchema } from '@hub/proto/gen/hub/hardware/control/v1/control_pb';
import { SnapshotSchema } from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { hardwareControlClient, hardwareMonitorClient, validateHardwareContract } from './hardwareWire';

const TIMEOUT_MS = 5_000;
const headers = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Called only after confirming that Headscale bound this address to this enrollment. */
export async function verifyCompatReadiness(
  origin: string, monitorToken: string, controlToken: string | null,
  monitorOnly = false,
): Promise<void> {
  // Readiness is the live hardware snapshot only. Model and metric probes were
  // dropped: an engine may be legitimately mid-restart (a switch the Hub
  // itself just triggered) while enrollment finishes, and probing /v1/models
  // or /metrics then failed the whole enrollment with a 502 and left the
  // device stuck in a half-registered state. monitorOnly is kept in the
  // signature for callers; it no longer changes the probe set.
  void monitorOnly;
  await hardwareMonitorClient(origin).getSnapshot({}, { headers: headers(monitorToken), timeoutMs: TIMEOUT_MS })
    .then(({ snapshot }) => {
      if (!snapshot) throw new Error('device_snapshot_unavailable');
      validateHardwareContract(SnapshotSchema, snapshot);
      if (Math.abs(Date.now() - snapshot.sampledAt) > 60_000) throw new Error('device_snapshot_stale');
    });
  if (controlToken) {
    await verifyCompatControl(origin, controlToken);
  }
}

export async function verifyCompatControl(origin: string, token: string): Promise<string[]> {
  const response = await hardwareControlClient(origin).getStatus({}, { headers: headers(token), timeoutMs: TIMEOUT_MS });
  validateHardwareContract(GetStatusResponseSchema, response);
  if (!response.observed || !response.modes.length) throw new Error('device_control_unavailable');
  return response.modes.map(mode => mode.id);
}
