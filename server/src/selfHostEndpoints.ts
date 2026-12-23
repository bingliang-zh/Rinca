import * as crypto from 'node:crypto';
import { getDb } from './db';
import { engineLinkOrigin } from './engineInstance';
import { engineHardwareConnection } from './engineHardwareFrames';

export interface SelfHostEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  /** Admin surface: the stored key is returned so settings forms can show it (masked by the SecretInput). */
  apiKey?: string;
  enabled: boolean;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
  legacy?: boolean;
  parentEndpointId?: string;
}

export interface SelfHostEndpointRecord extends SelfHostEndpoint {
  apiKey: string;
  pairedTailnetOrigin?: string;
}

const SELECT_ENDPOINT = `SELECT p.*, d.id AS device_id, d.hardware_hub_id, d.hardware_origin
  FROM self_host_endpoints p
  LEFT JOIN engine_devices d ON p.id = 'engine:' || d.enrollment_id`;


function cleanBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('baseUrl is required');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('baseUrl must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('baseUrl must use http or https');
  }
  url.username = '';
  url.password = '';
  return url.toString().replace(/\/+$/, '');
}

function publicEndpoint(row: SelfHostEndpointRecord): SelfHostEndpoint {
  const { pairedTailnetOrigin, ...safe } = row;
  return { ...safe, ...(row.parentEndpointId && { apiKey: undefined }),
    baseUrl: pairedTailnetOrigin ?? safe.baseUrl, hasApiKey: Boolean(safe.apiKey) };
}

function rowToRecord(row: any): SelfHostEndpointRecord {
  const pairedTailnetOrigin = row.hardware_hub_id ? String(row.hardware_origin) : undefined;
  return {
    id: String(row.id),
    name: String(row.name),
    baseUrl: pairedTailnetOrigin ? engineLinkOrigin(row.hardware_hub_id, pairedTailnetOrigin) : String(row.base_url),
    ...(pairedTailnetOrigin ? { pairedTailnetOrigin } : {}),
    apiKey: typeof row.api_key === 'string' ? row.api_key : '',
    enabled: row.enabled !== 0,
    hasApiKey: Boolean(row.api_key),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// Child routes only exist while announced by this pairing. Their credential
// and enabled flag are inherited, never copied into independent database rows.
function expandEndpoint(row: any): SelfHostEndpointRecord[] {
  const parent = rowToRecord(row);
  const engines = row.device_id ? engineHardwareConnection(row.device_id)?.engines : undefined;
  if (!engines) return [parent];
  if (!engines.length) return [{ ...parent, enabled: false }];
  return [parent, ...engines.slice(1).map(({ id, name }) => {
    const path = `/services/${id}`;
    return { ...parent, id: `${parent.id}:${id}`, name: `${parent.name} · ${name}`, parentEndpointId: parent.id,
      baseUrl: parent.baseUrl + path,
      pairedTailnetOrigin: parent.pairedTailnetOrigin ? parent.pairedTailnetOrigin + path : undefined };
  })];
}

export function listSelfHostEndpointRecords(): SelfHostEndpointRecord[] {
  const rows = getDb().prepare(`${SELECT_ENDPOINT} ORDER BY p.created_at ASC`).all() as any[];
  return rows.flatMap(expandEndpoint);
}

export function listSelfHostEndpoints(): SelfHostEndpoint[] {
  return listSelfHostEndpointRecords().map(publicEndpoint);
}

export function getSelfHostEndpointRecord(id: string): SelfHostEndpointRecord | null {
  const parent = /^(engine:[a-f0-9-]{36}):[a-z0-9_-]+$/.exec(id)?.[1] ?? id;
  const row = getDb().prepare(`${SELECT_ENDPOINT} WHERE p.id = ?`).get(parent);
  return row ? expandEndpoint(row).find(endpoint => endpoint.id === id) ?? null : null;
}

export function saveSelfHostEndpoint(input: {
  id?: string;
  name?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  enabled?: unknown;
}): SelfHostEndpoint {
  const existing = input.id ? getSelfHostEndpointRecord(input.id) : null;
  const now = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
  if (existing?.parentEndpointId) throw new Error('manage this endpoint through its engine device');
  if (input.id && !existing) throw new Error('endpoint not found');
  const name = typeof input.name === 'string' && input.name.trim()
    ? input.name.trim().slice(0, 120)
    : existing?.name ?? 'Self-host endpoint';
  const baseUrl = input.baseUrl === undefined
    ? existing?.pairedTailnetOrigin ?? existing?.baseUrl
    : cleanBaseUrl(input.baseUrl);
  if (existing?.pairedTailnetOrigin && (baseUrl !== existing.pairedTailnetOrigin
    || (input.apiKey !== undefined && input.apiKey !== existing.apiKey))) {
    throw new Error('change the paired address or credentials by re-enrolling the engine device');
  }
  if (!baseUrl) throw new Error('baseUrl is required');
  const apiKey = input.apiKey === undefined
    ? existing?.apiKey ?? ''
    : input.apiKey === null
      ? ''
      : typeof input.apiKey === 'string' ? input.apiKey.trim() : (() => { throw new Error('apiKey must be a string'); })();
  const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled !== false;
  const id = existing?.id ?? input.id ?? crypto.randomUUID();

  getDb().prepare(`
    INSERT INTO self_host_endpoints (id, name, base_url, api_key, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      base_url = excluded.base_url,
      api_key = excluded.api_key,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(id, name, baseUrl, apiKey, enabled ? 1 : 0, existing?.createdAt ?? now, now);

  return publicEndpoint(getSelfHostEndpointRecord(id)!);
}

export function deleteSelfHostEndpoint(id: string): void {
  if (getSelfHostEndpointRecord(id)?.parentEndpointId) throw new Error('manage this endpoint through its engine device');
  getDb().prepare('DELETE FROM self_host_endpoints WHERE id = ?').run(id);
}
