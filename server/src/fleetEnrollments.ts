/**
 * Unified fleet enrollment (spec 63). The Fleet UI mints a 24 h single-use
 * enrollment token bound to the authenticated owner key; the device redeems
 * it once for a Hub-generated device token. The key↔device binding is
 * remembered server-side in the enrollment row — no Hub API key travels from
 * the device. auth-off / trusted-LAN keeps the zero-token direct join.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { paths } from './paths';
import { getDb } from './db';
import { TRUSTED_LAN_API_KEY_ID } from './auth';
import { isTrustedLanMode } from './trustedLanMode';
import { notifyFleetNotice } from './fleetBrowserEvents';
import { syncTailnetPolicy } from './tailnetPolicySync';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const ENROLLMENT_TTL = 24 * 60 * 60 * 1000;

export const fleetEnrollmentsRouter = Router();

function quota(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  return Number(raw);
}

/** The per-owner tailnet tag derived from the immutable key id (spec 63). */
export function fleetOwnerTag(ownerKeyId: string): string {
  return `tag:fleet-${createHash('sha256').update(ownerKeyId).digest('hex').slice(0, 16)}`;
}

export function createFleetEnrollment(ownerKeyId: string): { id: string; token: string; createdAt: number; expiresAt: number } {
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const createdAt = Date.now();
  getDb().prepare(`INSERT INTO fleet_enrollments (id, api_key_id, token_hash, tag, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(id, ownerKeyId, hash(token), fleetOwnerTag(ownerKeyId), createdAt);
  return { id, token, createdAt, expiresAt: createdAt + ENROLLMENT_TTL };
}

export function listFleetEnrollments(ownerKeyId: string) {
  const rows = getDb().prepare(`SELECT id, api_key_id AS ownerKeyId, tag, created_at AS createdAt,
    used_at AS usedAt, revoked_at AS revokedAt, device_id AS deviceId
    FROM fleet_enrollments WHERE api_key_id = ? ORDER BY created_at DESC`).all(ownerKeyId) as unknown as Array<Record<string, unknown>>;
  return rows.map(row => ({ ...row, expiresAt: Number(row.createdAt) + ENROLLMENT_TTL }));
}

export function revokeFleetEnrollment(ownerKeyId: string, id: string): boolean {
  return getDb().prepare(`UPDATE fleet_enrollments SET revoked_at = ?
    WHERE id = ? AND api_key_id = ? AND used_at IS NULL AND revoked_at IS NULL`).run(Date.now(), id, ownerKeyId).changes === 1;
}

function pendingEnrollment(token: string): { id: string; api_key_id: string } | undefined {
  if (!TOKEN.test(token)) return undefined;
  return getDb().prepare(`SELECT id, api_key_id FROM fleet_enrollments
    WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`)
    .get(hash(token), Date.now() - ENROLLMENT_TTL) as unknown as { id: string; api_key_id: string } | undefined;
}

function ownerUsable(ownerKeyId: string): boolean {
  if (ownerKeyId === TRUSTED_LAN_API_KEY_ID) return isTrustedLanMode();
  return Boolean(getDb().prepare('SELECT 1 FROM api_keys WHERE id = ? AND enabled = 1').get(ownerKeyId));
}

const cleanName = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && [...name].length <= 128 ? name : null;
};

/**
 * Device-facing redeem. Mounted before fleet API-key auth: the credential is
 * the enrollment token itself, and an absent credential only enrolls on an
 * auth-off (trusted-LAN) Hub — an invalid token is never treated as auth-off.
 */
export async function fleetEnrollHandler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
  let enrollmentId: string | null = null;
  let ownerKeyId: string;
  if (bearer) {
    const pending = pendingEnrollment(bearer);
    if (!pending || !ownerUsable(pending.api_key_id)) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
    enrollmentId = pending.id;
    ownerKeyId = pending.api_key_id;
  } else if (isTrustedLanMode()) {
    ownerKeyId = TRUSTED_LAN_API_KEY_ID;
  } else {
    res.status(401).json({ error: 'invalid_enrollment_token' }); return;
  }

  const name = cleanName(req.body?.hostname), platform = req.body?.platform;
  if (!name || !['macOS', 'Linux', 'Windows'].includes(platform)) { res.status(400).json({ error: 'invalid_device' }); return; }

  const devices = getDb().prepare('SELECT COUNT(*) AS c FROM fleet_devices WHERE api_key_id = ?').get(ownerKeyId) as { c: number };
  if (devices.c >= quota('HUB_MAX_DEVICES_PER_KEY', 20)) { res.status(409).json({ error: 'device_quota_exceeded' }); return; }

  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('base64url');
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (enrollmentId) {
      const consumed = db.prepare(`UPDATE fleet_enrollments SET used_at = ?, device_id = ?
        WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL RETURNING id`).get(Date.now(), deviceId, enrollmentId);
      if (!consumed) { db.exec('ROLLBACK'); res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
    }
    db.prepare('INSERT INTO fleet_devices (id, api_key_id, name, platform, token_hash) VALUES (?, ?, ?, ?, ?)')
      .run(deviceId, ownerKeyId, name, platform, hash(deviceToken));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  notifyFleetNotice(ownerKeyId, { kind: 'devices' });
  // The policy document gained this owner's tag (or it was already there);
  // a failed upload does not invalidate the device token, and the next
  // enrollment or removal retries.
  await syncTailnetPolicy().catch(() => undefined);
  res.json({ device_token: deviceToken });
}

fleetEnrollmentsRouter.post(paths.fleet.enrollments, (req: Request, res: Response) => {
  const owner = req.apiKey!.id;
  const pending = getDb().prepare(`SELECT COUNT(*) AS c FROM fleet_enrollments
    WHERE api_key_id = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`).get(owner, Date.now() - ENROLLMENT_TTL) as { c: number };
  if (pending.c >= quota('HUB_MAX_PENDING_ENROLLMENTS_PER_KEY', 5)) { res.status(409).json({ error: 'enrollment_quota_exceeded' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json(createFleetEnrollment(owner));
});

fleetEnrollmentsRouter.get(paths.fleet.enrollments, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ enrollments: listFleetEnrollments(req.apiKey!.id) });
});

fleetEnrollmentsRouter.delete(paths.fleet.enrollmentsById, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!revokeFleetEnrollment(req.apiKey!.id, String(req.params.id))) { res.sendStatus(404); return; }
  res.json({ ok: true });
});
