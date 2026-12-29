import { randomUUID } from 'node:crypto';
import { fromJson } from '@bufbuild/protobuf';
import {
  GetStatusResponseSchema,
  SetModeResponseSchema,
} from '@hub/proto/gen/hub/hardware/control/v1/control_pb';
import { GetSnapshotResponseSchema, SnapshotSchema } from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { validateHardwareContract, HardwareContractError } from './hardwareWire';
import { onApiKeyChange } from './auth';
import { getDb } from './db';
import { authenticateDeviceConnection } from './fleetDevices';
import { fleetConnections, type FleetConnection } from './fleetConnections';
import { engineEndpointId } from './engineEndpointId';
import { clearSelfHostEndpointCatalog } from './providerCatalog';

/**
 * Engine devices answer Hub requests on the device-initiated connection
 * (spec 63): request/response frames carry the existing `hub.hardware.*`
 * proto messages as JSON bodies. The Hub never dials into the device for
 * monitor or control traffic.
 */

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_PENDING = 32;

/** Raised when the device cannot serve a hardware request (offline, timeout, contract). */
export class EngineHardwareUnavailable extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = 'EngineHardwareUnavailable';
    this.code = code;
  }
}

interface PendingCall {
  op: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type ControlInput = { service: { id: string; action: string } };

export type EngineMediaKind = 'breeze-tts' | 'comfyui';

export interface EngineMediaAnnouncement {
  id: string;
  name: string;
  kind: EngineMediaKind;
  ops: boolean;
}

// Only identifiers and display names cross the device boundary, never origins.
function readEngines(raw: unknown): { id: string; name: string }[] | undefined {
  if (!Array.isArray(raw) || raw.length > 64) return undefined;
  const engines = new Map<string, string>();
  for (const item of raw) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(item.id) || engines.has(item.id)
      || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 160) return undefined;
    engines.set(item.id, item.name);
  }
  return Array.from(engines, ([id, name]) => ({ id, name }));
}

function readMedia(raw: unknown): EngineMediaAnnouncement[] | undefined {
  if (!Array.isArray(raw) || raw.length > 64) return undefined;
  const media = new Map<string, EngineMediaAnnouncement>();
  for (const item of raw) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(item.id) || media.has(item.id)
      || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 160
      || (item.kind !== 'breeze-tts' && item.kind !== 'comfyui')
      || typeof item.ops !== 'boolean') return undefined;
    media.set(item.id, { id: item.id, name: item.name, kind: item.kind, ops: item.kind === 'comfyui' && item.ops });
  }
  return Array.from(media.values());
}

export interface EngineHardwareConnection {
  engines?: { id: string; name: string }[];
  media?: EngineMediaAnnouncement[];
  readonly deviceId: string;
  /** Whether the daemon announced the monitor/control surfaces on this connection. */
  monitorCapable: boolean;
  controlCapable: boolean;
  getSnapshot(timeoutMs?: number): Promise<unknown>;
  getStatus(timeoutMs?: number): Promise<unknown>;
  setService(request: ControlInput, timeoutMs?: number): Promise<unknown>;
}

const connections = new Map<string, EngineHardwareConnection & { close(): void }>();

/** The live frame connection for one enrolled engine device, if any. */
export function engineHardwareConnection(deviceId: string): EngineHardwareConnection | null {
  return connections.get(deviceId) ?? null;
}

/** Whether the device answered over the dialed connection with its monitor surface up. */
export function engineHardwareMonitorReady(deviceId: string): boolean {
  return connections.get(deviceId)?.monitorCapable ?? false;
}

/** Whether the device announced its control surface on the live connection. */
export function engineHardwareControlReady(deviceId: string): boolean {
  return connections.get(deviceId)?.controlCapable ?? false;
}

export function closeAllEngineHardwareConnectionsForTests(): void {
  for (const connection of connections.values()) connection.close();
  connections.clear();
}

/**
 * Attaches an authenticated engine-device socket. The frame protocol is the
 * hardware surface plus a capability announcement event; Pi session ops are
 * fleet-only and unknown events are ignored rather than forwarded.
 */
export function attachEngineHardware(
  { deviceId, ownerId }: { deviceId: string; ownerId: string },
  token: string,
  send: (message: string) => void,
  closeTransport: () => void,
) {
  const pending = new Map<string, PendingCall>();
  const connection = {} as EngineHardwareConnection & { close(): void };
  let closed = false;
  connection.monitorCapable = false;
  connection.controlCapable = false;
  function request(op: string, params: object, timeoutMs: number): Promise<unknown> {
    if (closed) return Promise.reject(new EngineHardwareUnavailable('device_disconnected'));
    if (pending.size >= MAX_PENDING) return Promise.reject(new EngineHardwareUnavailable('device_busy'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        console.error(`[hub] engine frame timeout: device=${deviceId} op=${op}`);
        reject(new EngineHardwareUnavailable('device_timeout'));
      }, timeoutMs);
      pending.set(id, { op, resolve, reject, timer });
      try { send(JSON.stringify({ v: 1, type: 'request', id, op, params })); }
      catch { clearTimeout(timer); pending.delete(id); reject(new EngineHardwareUnavailable('device_disconnected')); }
    });
  }
  function finish(call: PendingCall, ok: boolean, payload: unknown): void {
    clearTimeout(call.timer);
    if (!ok) console.error(`[hub] engine frame error: device=${deviceId} op=${call.op} error=${JSON.stringify(payload)}`);
    if (ok) call.resolve(payload);
    else {
      const safe = (value: unknown) => /^[a-z0-9_]{1,64}$/.test(String(value ?? '')) ? String(value) : undefined;
      // The frame error's detail (e.g. operation_pending) is what lets the
      // control layer restore the HTTP semantics the device answered with.
      call.reject(new EngineHardwareUnavailable(safe((payload as any)?.code) ?? 'device_error',
        safe((payload as any)?.message)));
    }
  }
  connection.getSnapshot = async (timeoutMs = REQUEST_TIMEOUT_MS) => {
    const result = await request('hardware.get_snapshot', {}, timeoutMs);
    const message = fromJson(GetSnapshotResponseSchema, (result ?? {}) as never);
    if (!message.snapshot) throw new HardwareContractError('device_snapshot_unavailable');
    validateHardwareContract(SnapshotSchema, message.snapshot);
    return message.snapshot;
  };
  connection.getStatus = async (timeoutMs = REQUEST_TIMEOUT_MS) => {
    const result = await request('hardware.get_status', {}, timeoutMs);
    const message = fromJson(GetStatusResponseSchema, (result ?? {}) as never);
    validateHardwareContract(GetStatusResponseSchema, message);
    return message;
  };
  connection.setService = async (input, timeoutMs = REQUEST_TIMEOUT_MS) => {
    const result = await request('hardware.set_service', { service: input.service }, timeoutMs);
    const response = fromJson(SetModeResponseSchema, (result ?? {}) as never);
    validateHardwareContract(SetModeResponseSchema, response);
    return response;
  };
  connection.close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    fleetConnections.detach(deviceId, tracked);
    // A replaced connection must never evict the newer registration.
    if (connections.get(deviceId) === connection) connections.delete(deviceId);
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new EngineHardwareUnavailable('device_disconnected')); }
    pending.clear();
    closeTransport();
  };
  const tracked: FleetConnection = { close: connection.close };
  const unsubscribe = onApiKeyChange(ownerId, () => {
    if (!authenticateDeviceConnection(token) && fleetConnections.get(deviceId) === tracked) tracked.close();
  });
  fleetConnections.attach(deviceId, ownerId, tracked);
  connections.set(deviceId, connection);
  return {
    close: tracked.close,
    detach: connection.close,
    receive(raw: string): void {
      if (closed || fleetConnections.get(deviceId) !== tracked) return;
      let frame: any;
      try { frame = JSON.parse(raw); } catch { return; }
      if (frame?.v !== 1) return;
      if (frame.type === 'response' && typeof frame.id === 'string') {
        const call = pending.get(frame.id);
        if (!call) return;
        pending.delete(frame.id);
        finish(call, frame.ok === true, frame.ok ? frame.result : frame.error);
        return;
      }
      if (frame.type === 'event' && frame.op === 'engine.capabilities') {
        if (typeof frame.monitor === 'boolean' && typeof frame.control === 'boolean') {
          connection.monitorCapable = frame.monitor;
          const db = getDb();
          // Only the authenticated device can update its display labels. Older
          // agents omit deviceName; never infer identity from a supplied name.
          const name = frame.deviceName;
          if (typeof name === 'string' && name && name === name.trim() && name.length <= 240
            && [...name].length <= 120 && !/\p{Cc}/u.test(name)) {
            db.exec('SAVEPOINT engine_label');
            try {
              const renamed = db.prepare(`UPDATE engine_devices SET name = ? WHERE id = ?
                AND token_hash IS NOT NULL AND name <> ?`).run(name, deviceId, name);
              if (renamed.changes) db.prepare('UPDATE self_host_endpoints SET name = ?, updated_at = ? WHERE id = ?')
                .run(name, Date.now(), engineEndpointId(deviceId));
            } catch (error) {
              db.exec('ROLLBACK TO engine_label');
              throw error;
            } finally {
              db.exec('RELEASE engine_label');
            }
          }
          // Enrollment is authoritative: monitor-only devices have no data
          // plane and cannot opt into control by announcing an older capability.
          connection.controlCapable = frame.control && !!db.prepare(`SELECT 1 FROM engine_devices
            WHERE id = ? AND hardware_origin IS NOT NULL`).get(deviceId);
          const previousEngines = connection.engines;
          const idle = Array.isArray(frame.engines) && frame.engines.length === 0;
          connection.engines = connection.controlCapable || idle ? readEngines(frame.engines) : undefined;
          connection.media = connection.controlCapable ? readMedia(frame.media) : undefined;
          if (previousEngines || connection.engines) {
            const parent = engineEndpointId(deviceId);
            // The same declared ID can now route to a different local port.
            const children = [...(previousEngines ?? []), ...(connection.engines ?? [])];
            for (const id of new Set(children.map(child => child.id))) clearSelfHostEndpointCatalog(`${parent}:${id}`);
          }
          if (connection.controlCapable) {
            // Enrollment grants service control automatically once the authenticated
            // device announces a usable control surface. A deliberate Admin
            // revocation is sticky across reconnects until explicitly re-granted.
            db.prepare(`UPDATE engine_devices SET control_enabled = 1
              WHERE id = ? AND control_enabled = 0 AND control_grant_revoked = 0
                AND token_hash IS NOT NULL
                AND EXISTS (SELECT 1 FROM engine_enrollments e
                  WHERE e.id = engine_devices.enrollment_id
                    AND e.used_at IS NOT NULL AND e.revoked_at IS NULL)`)
              .run(deviceId);
          } else {
            db.prepare('UPDATE engine_devices SET control_enabled = 0 WHERE id = ?').run(deviceId);
          }
        }
        return;
      }
      if (frame.type === 'event' && frame.op === 'gateway.revision') {
        // The shared event plane records the revision for every device kind.
        const { revision } = frame;
        if (revision === null || (typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision))) {
          fleetConnections.setRevision(deviceId, tracked, revision);
        }
      }
    },
  };
}
