import { GetStatusResponseSchema } from '@hub/proto/gen/hub/hardware/control/v1/control_pb';
import { SnapshotSchema } from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { engineHardwareConnection } from './engineHardwareFrames';
import { hardwareControlClient, hardwareMonitorClient, validateHardwareContract } from './hardwareWire';

const TIMEOUT_MS = 5_000;
const headers = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * Readiness. When the daemon has a live dialed connection (spec 63) its
 * surfaces are probed there. The direct-URL probes remain only for
 * transitional LAN enrollments that still present monitor/control
 * credentials; managed enrollments never dial into the device.
 */
export async function verifyEngineReadiness(
  origin: string, monitorToken: string, controlToken: string | null,
  monitorOnly = false, deviceId?: string,
): Promise<void> {
  const frames = deviceId ? engineHardwareConnection(deviceId) : null;
  if (frames?.monitorCapable) {
    const snapshot = await frames.getSnapshot(TIMEOUT_MS) as any;
    validateHardwareContract(SnapshotSchema, snapshot);
    if (Math.abs(Date.now() - snapshot.sampledAt) > 60_000) throw new Error('device_snapshot_stale');
    if (controlToken) {
      if (!frames.controlCapable) throw new Error('device_control_unavailable');
      await frames.getStatus(TIMEOUT_MS);
    }
    return;
  }
  if (!origin || !monitorToken) throw new Error('device_connection_unavailable');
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
    await verifyEngineControl(origin, controlToken);
  }
}

export async function verifyEngineControl(origin: string, token: string): Promise<string[]> {
  const response = await hardwareControlClient(origin).getStatus({}, { headers: headers(token), timeoutMs: TIMEOUT_MS });
  validateHardwareContract(GetStatusResponseSchema, response);
  if (!response.observed || !response.modes.length) throw new Error('device_control_unavailable');
  return response.modes.map(mode => mode.id);
}
