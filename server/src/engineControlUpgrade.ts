import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { getDb } from './db';
import { engineEndpointId } from './engineEndpointId';
import { engineLinkOrigin } from './engineInstance';
import { verifyEngineControl } from './engineReadiness';
import { engineHubOrigin, publishEnrollments } from './engineEnroll';

const GRANT_TTL = 15 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const script = path.join(__dirname, '..', 'engine', 'enable-control.sh');

export function mintControlUpgrade(id: string): string | null {
  const token = randomBytes(32).toString('base64url');
  // Transitional LAN enrollments only: dialed devices (hardware_hub_id set)
  // gate control with the scope bit, never with a handed-out credential.
  const changed = getDb().prepare(`UPDATE engine_enrollments SET control_grant_hash = ?, control_grant_created_at = ?
    WHERE id = ? AND used_at IS NOT NULL AND revoked_at IS NULL AND hardware_hub_id IS NULL
      AND device_token_hash IS NOT NULL AND hardware_origin IS NOT NULL AND monitor_token IS NOT NULL
      AND device_profile = 'rebecca' AND control_token IS NULL`).run(hash(token), Date.now(), id);
  return changed.changes === 1 ? token : null;
}

export function engineControlUpgradeScript(req: Request, res: Response) {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const origin = engineHubOrigin(req);
  if (!origin?.startsWith('https://')) { res.sendStatus(400); return; }
  const row = TOKEN.test(token) && getDb().prepare(`SELECT id,hardware_hub_id FROM engine_enrollments
    WHERE control_grant_hash = ? AND control_grant_created_at > ? AND control_token IS NULL AND revoked_at IS NULL`)
    .get(hash(token), Date.now() - GRANT_TTL);
  if (!row) { res.sendStatus(403); return; }
  // Both IDs are generated UUIDs, never device-supplied display data.
  const uuid = /^[a-f0-9-]{36}$/;
  if (!uuid.test(String(row.id)) || !uuid.test(String(row.hardware_hub_id))) { res.sendStatus(500); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/x-shellscript').send('#!/usr/bin/env bash\n'
    + `export HUB_ENGINE_HUB_URL='${origin}' HUB_ENGINE_HUB_INSTANCE_ID='${row.hardware_hub_id}'\n`
    + `export HUB_ENGINE_ENROLLMENT_ID='${row.id}' HUB_ENGINE_CONTROL_GRANT='${token}'\n`
    + readFileSync(script, 'utf8'));
}

export async function engineControlUpgradeHandler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const receipt = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
  const grant = req.body?.grant;
  const credential = req.body?.controlToken;
  if (!receipt || typeof grant !== 'string' || !TOKEN.test(grant) || typeof credential !== 'string' || !TOKEN.test(credential)
    || new Set([receipt, grant, credential]).size !== 3) { res.sendStatus(400); return; }
  const db = getDb();
  const row = db.prepare(`SELECT id, hardware_hub_id, hardware_origin, control_token, monitor_token, control_grant_hash, control_grant_created_at
    FROM engine_enrollments WHERE device_token_hash = ? AND revoked_at IS NULL AND used_at IS NOT NULL
      AND hardware_hub_id IS NOT NULL AND device_profile = 'rebecca'`).get(hash(receipt));
  if (!row || row.id !== req.body.enrollmentId || row.hardware_hub_id !== req.body.hubInstanceId) { res.sendStatus(403); return; }
  if (row.control_token === credential) { res.sendStatus(204); return; }
  if (row.control_token !== null) { res.sendStatus(409); return; }
  if (row.control_grant_hash !== hash(grant) || Number(row.control_grant_created_at) <= Date.now() - GRANT_TTL) { res.sendStatus(403); return; }
  const endpointId = engineEndpointId(String(row.id));
  const data = db.prepare('SELECT api_key FROM self_host_endpoints WHERE id = ?').get(endpointId);
  if (!data || credential === data.api_key || credential === row.monitor_token) { res.sendStatus(400); return; }
  try {
    const modes = await verifyEngineControl(engineLinkOrigin(String(row.hardware_hub_id), String(row.hardware_origin)), credential);
    if (!['basalt-comfyui', 'basalt', 'tensorfold', 'strata'].every(mode => modes.includes(mode))) throw new Error('missing modes');
  } catch { res.status(502).json({ error: 'device_control_not_ready' }); return; }
  const saved = db.prepare(`UPDATE engine_enrollments SET control_token = ?, control_grant_hash = NULL, control_grant_created_at = NULL
    WHERE id = ? AND hardware_hub_id = ? AND hardware_origin = ? AND device_token_hash = ?
      AND control_grant_hash = ? AND control_grant_created_at > ? AND revoked_at IS NULL AND control_token IS NULL
      AND EXISTS (SELECT 1 FROM self_host_endpoints WHERE id = ? AND api_key = ?)`)
    .run(credential, row.id!, row.hardware_hub_id!, row.hardware_origin!, hash(receipt), hash(grant), Date.now() - GRANT_TTL, endpointId, data.api_key!);
  if (saved.changes !== 1) { res.sendStatus(409); return; }
  publishEnrollments();
  res.sendStatus(204);
}

export function engineControlUpgradeBinary(req: Request, res: Response) {
  const grant = typeof req.query.token === 'string' ? req.query.token : '';
  const arch = req.query.arch;
  if (arch !== 'amd64' && arch !== 'arm64') { res.sendStatus(400); return; }
  if (!TOKEN.test(grant) || !getDb().prepare(`SELECT 1 FROM engine_enrollments WHERE control_grant_hash = ?
    AND control_grant_created_at > ? AND control_token IS NULL AND revoked_at IS NULL`).get(hash(grant), Date.now() - GRANT_TTL)) {
    res.sendStatus(403); return;
  }
  const file = path.resolve(process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data'), 'hub-engine-daemon', `hub-engine-daemon-linux-${arch}`);
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/octet-stream').sendFile(file);
}
