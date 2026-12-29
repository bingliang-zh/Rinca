import { getDb } from './db';
import { engineHardwareConnection, type EngineMediaKind } from './engineHardwareFrames';
import { engineLinkOrigin } from './engineInstance';
import { getServiceConfig, type EngineServiceRef } from './serviceConfig';

export type { EngineMediaKind, EngineServiceRef };

export interface ResolvedMediaTarget {
  mode: 'engine' | 'direct';
  baseUrl: string;
  headers: Record<string, string>;
  opsBaseUrl?: string;
  deviceId?: string;
  serviceId?: string;
}

export interface AvailableEngineMediaService {
  deviceId: string;
  deviceName: string;
  serviceId: string;
  serviceName: string;
  kind: EngineMediaKind;
  ops: boolean;
}

interface PairedDeviceRow {
  id: string;
  name: string;
  hardware_origin: string;
  hardware_hub_id: string | null;
  api_key: string;
}

const SELECT_PAIRED_DEVICES = `
  SELECT d.id, d.name, d.hardware_origin, d.hardware_hub_id, p.api_key
  FROM engine_devices d
  JOIN engine_enrollments e ON e.id = d.enrollment_id
  JOIN self_host_endpoints p ON p.id = 'engine:' || d.enrollment_id
  WHERE e.used_at IS NOT NULL
    AND e.revoked_at IS NULL
    AND d.hardware_origin IS NOT NULL
    AND p.enabled != 0
`;

function deviceOrigin(row: PairedDeviceRow): string | null {
  try {
    const raw = row.hardware_hub_id
      ? engineLinkOrigin(row.hardware_hub_id, row.hardware_origin)
      : row.hardware_origin;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function listAvailableEngineMediaServices(kind?: EngineMediaKind): AvailableEngineMediaService[] {
  const rows = getDb()
    .prepare(`${SELECT_PAIRED_DEVICES} ORDER BY e.created_at ASC, d.id ASC`)
    .all() as unknown as PairedDeviceRow[];
  const result: AvailableEngineMediaService[] = [];
  for (const row of rows) {
    const media = engineHardwareConnection(row.id)?.media;
    if (!media?.length) continue;
    for (const service of media) {
      if (kind && service.kind !== kind) continue;
      result.push({
        deviceId: row.id,
        deviceName: row.name,
        serviceId: service.id,
        serviceName: service.name,
        kind: service.kind,
        ops: service.ops,
      });
    }
  }
  return result;
}

export function resolveEngineMediaService(
  ref: EngineServiceRef,
  expectedKind: EngineMediaKind,
): ResolvedMediaTarget | null {
  const row = getDb()
    .prepare(`${SELECT_PAIRED_DEVICES} AND d.id = ?`)
    .get(ref.deviceId) as unknown as PairedDeviceRow | undefined;
  if (!row) return null;
  const announced = engineHardwareConnection(row.id)?.media?.find(
    (item) => item.id === ref.serviceId && item.kind === expectedKind,
  );
  if (!announced) return null;
  const origin = deviceOrigin(row);
  if (!origin) return null;
  const headers: Record<string, string> = row.api_key ? { Authorization: `Bearer ${row.api_key}` } : {};
  return {
    mode: 'engine',
    baseUrl: `${origin}/services/${encodeURIComponent(announced.id)}`,
    headers,
    ...(announced.ops ? { opsBaseUrl: `${origin}/ops/${encodeURIComponent(announced.id)}` } : {}),
    deviceId: row.id,
    serviceId: announced.id,
  };
}

export function isBreezeTtsConfigured(): boolean {
  const config = getServiceConfig();
  return Boolean(config.breezeTtsEngine || config.breezeTtsBaseUrl);
}

export function resolveBreezeTtsTarget(override?: {
  breezeTtsEngine?: EngineServiceRef | null;
  breezeTtsBaseUrl?: string;
}): ResolvedMediaTarget | null {
  const config = getServiceConfig();
  const engine = override && override.breezeTtsEngine !== undefined
    ? override.breezeTtsEngine
    : config.breezeTtsEngine;
  if (engine) {
    // Fail closed when Engine mode is selected; never fall back to Direct URL.
    return resolveEngineMediaService(engine, 'breeze-tts');
  }
  const baseUrl = override && override.breezeTtsBaseUrl !== undefined
    ? override.breezeTtsBaseUrl
    : config.breezeTtsBaseUrl;
  return baseUrl ? { mode: 'direct', baseUrl: baseUrl.replace(/\/+$/, ''), headers: {} } : null;
}

export function isComfyUIConfigured(): boolean {
  const config = getServiceConfig();
  return Boolean(config.comfyuiEngine || config.comfyuiBaseUrl);
}

export function resolveComfyUITarget(override?: {
  comfyuiEngine?: EngineServiceRef | null;
  comfyuiBaseUrl?: string;
}): ResolvedMediaTarget | null {
  const config = getServiceConfig();
  const engine = override && override.comfyuiEngine !== undefined
    ? override.comfyuiEngine
    : config.comfyuiEngine;
  if (engine) {
    return resolveEngineMediaService(engine, 'comfyui');
  }
  const baseUrl = override && override.comfyuiBaseUrl !== undefined
    ? override.comfyuiBaseUrl
    : config.comfyuiBaseUrl;
  return baseUrl ? { mode: 'direct', baseUrl: baseUrl.replace(/\/+$/, ''), headers: {} } : null;
}

export function resolveComfyUIOpsTarget(override?: {
  comfyuiEngine?: EngineServiceRef | null;
}): { baseUrl: string; headers: Record<string, string> } | null {
  const config = getServiceConfig();
  const engine = override && override.comfyuiEngine !== undefined
    ? override.comfyuiEngine
    : config.comfyuiEngine;
  if (!engine) return null;
  const resolved = resolveEngineMediaService(engine, 'comfyui');
  if (!resolved?.opsBaseUrl) return null;
  return { baseUrl: resolved.opsBaseUrl, headers: resolved.headers };
}

export function isComfyUIOpsConfigured(): boolean {
  return Boolean(resolveComfyUIOpsTarget());
}
