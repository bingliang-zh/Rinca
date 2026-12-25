/**
 * Unified fleet enrollment (spec 63). The Fleet UI mints a 24 h single-use
 * enrollment token bound to the authenticated owner key. Bootstrap stages
 * a Hub-generated device token, and device-surface confirmation consumes the
 * enrollment. The owner binding lives on the enrollment — no Hub API key travels from
 * the device. auth-off / trusted-LAN keeps the zero-token direct join.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { paths } from './paths';
import { getDb } from './db';
import { TRUSTED_LAN_API_KEY_ID } from './auth';
import { isTrustedLanMode } from './trustedLanMode';
import { notifyFleetNotice } from './fleetBrowserEvents';
import { syncTailnetPolicy, syncTailnetPolicyAfterChange } from './tailnetPolicySync';
import { isTailnetIpv4 } from './tailnet';
import { openAdmission, sealAdmission } from './engineAdmission';
import { DEVICE_ENROLLMENT_TTL_MS, engineHeadscaleConfig, admissionKeyNodeAddresses, admissionKeyOwnsAddress, expireAdmissionKey, issueAdmissionKey, revokeAdmissionKey } from './engineHeadscale';
import { dialPeerHint, hubNetworkMode, resolveHubDialUrl } from './networkMode';
import { FLEET_PROTOCOL_VERSION } from './fleetTransports';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const ENROLLMENT_TTL = DEVICE_ENROLLMENT_TTL_MS;
const ADMISSION_TTL = 10 * 60 * 1000;
const issuingFleetAdmissions = new Set<string>();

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

/**
 * Revokes a pending enrollment and logs out any Headscale node that already
 * joined with its admission key (spec 63). A failed remote cleanup throws so
 * the caller reports 503 and retries; the revoked row keeps the key id for
 * that retry and can never redeem again either way.
 */
export async function revokeFleetEnrollment(ownerKeyId: string, id: string): Promise<boolean> {
  let row = getDb().prepare(`UPDATE fleet_enrollments SET revoked_at = ?, tailnet_key_box = NULL, tailnet_key_expires_at = NULL, staged_token_hash = NULL
    WHERE id = ? AND api_key_id = ? AND used_at IS NULL AND revoked_at IS NULL
    RETURNING id, tag, tailnet_key_id`).get(Date.now(), id, ownerKeyId) as
    { id: string; tag: string; tailnet_key_id: string | null } | undefined;
  if (!row) {
    // A prior revoke whose Headscale cleanup failed; retry the logout.
    row = getDb().prepare(`SELECT id, tag, tailnet_key_id FROM fleet_enrollments
      WHERE id = ? AND api_key_id = ? AND used_at IS NULL AND revoked_at IS NOT NULL AND tailnet_key_id IS NOT NULL`)
      .get(id, ownerKeyId) as { id: string; tag: string; tailnet_key_id: string | null } | undefined;
  }
  if (!row) return false;
  if (row.tailnet_key_id) {
    const config = engineHeadscaleConfig();
    if (!config) throw new Error('headscale_unavailable');
    await revokeAdmissionKey(config, row.tailnet_key_id, row.tag);
    getDb().prepare('UPDATE fleet_enrollments SET tailnet_key_id = NULL WHERE id = ?').run(row.id);
  }
  await syncTailnetPolicyAfterChange();
  return true;
}

interface PendingFleetEnrollment {
  id: string;
  api_key_id: string;
  tag: string;
  created_at: number;
  tailnet_key_id: string | null;
  tailnet_key_box: string | null;
  tailnet_key_expires_at: number | null;
}

function pendingEnrollment(token: string): PendingFleetEnrollment | undefined {
  if (!TOKEN.test(token)) return undefined;
  return getDb().prepare(`SELECT id, api_key_id, tag, created_at, tailnet_key_id, tailnet_key_box, tailnet_key_expires_at
    FROM fleet_enrollments
    WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`)
    .get(hash(token), Date.now() - ENROLLMENT_TTL) as unknown as PendingFleetEnrollment | undefined;
}

/**
 * Fleet tailnet admission (spec 63): the redeeming device asks for a
 * single-use PreAuthKey carrying the DB-recorded per-owner tag, joins the
 * Hub-managed Headscale, and proves the join at redeem. The key is sealed to
 * the enrollment-token holder, so a lost admission reply replays to the same
 * device and nobody else. A 404 answers when no Headscale is configured —
 * auth-off / trusted-LAN deployments enroll without tailnet admission.
 */
export async function fleetEnrollTailnetKeyHandler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
  const pending = token && pendingEnrollment(token);
  if (!pending || !ownerUsable(pending.api_key_id)) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
  const config = engineHeadscaleConfig();
  if (!config) { res.sendStatus(404); return; }
  if (issuingFleetAdmissions.has(pending.id)) { res.status(409).json({ error: 'tailnet_admission_busy' }); return; }
  issuingFleetAdmissions.add(pending.id);
  try {
    // Publish the pending owner's tag before requesting its admission key.
    await syncTailnetPolicy();
    if (pending.tailnet_key_id) {
      const keyId = pending.tailnet_key_id;
      const addresses = await admissionKeyNodeAddresses(config, keyId, pending.tag);
      if (!addresses && pending.tailnet_key_box && (pending.tailnet_key_expires_at ?? 0) > Date.now()) {
        // Still unjoined and unexpired: replay the sealed key to the holder
        // of the enrollment token instead of stranding it with a 409.
        try {
          res.json({ login_url: config.loginUrl, key: openAdmission(pending.tailnet_key_box, token!, pending.id) });
          return;
        } catch { /* sealed box unreadable (token raced a reissue): retire below */ }
      }
      // Joined but not redeemed (redeem reply lost or address refused), or
      // expired: retire the spent key and its node, then issue a fresh one.
      await revokeAdmissionKey(config, keyId, pending.tag);
      const fenced = getDb().prepare(`UPDATE fleet_enrollments
        SET tailnet_key_id = NULL, tailnet_key_box = NULL, tailnet_key_expires_at = NULL, staged_token_hash = NULL
        WHERE id = ? AND tailnet_key_id = ? AND used_at IS NULL AND revoked_at IS NULL`).run(pending.id, keyId);
      if (fenced.changes !== 1) { res.status(409).json({ error: 'tailnet_admission_changed' }); return; }
    }
    const expires = Math.min(Date.now() + ADMISSION_TTL, pending.created_at + ENROLLMENT_TTL);
    if (expires <= Date.now()) { res.status(409).json({ error: 'enrollment_expired' }); return; }
    const issued = await issueAdmissionKey(config, expires, pending.tag);
    const saved = getDb().prepare(`UPDATE fleet_enrollments
      SET tailnet_key_id = ?, tailnet_key_box = ?, tailnet_key_expires_at = ?
      WHERE id = ? AND tailnet_key_id IS NULL AND used_at IS NULL AND revoked_at IS NULL`)
      .run(issued.id, sealAdmission(issued.key, token!, pending.id), expires, pending.id);
    if (saved.changes !== 1) {
      await expireAdmissionKey(config, issued.id).catch(() => undefined);
      res.status(409).json({ error: 'tailnet_admission_changed' }); return;
    }
    res.json({ login_url: config.loginUrl, key: issued.key });
  } catch {
    res.status(503).json({ error: 'headscale_unavailable' });
  } finally {
    issuingFleetAdmissions.delete(pending.id);
  }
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
  const authorization = req.get('authorization');
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
  let ownerKeyId: string;
  let pending: PendingFleetEnrollment | undefined;
  if (bearer) {
    pending = pendingEnrollment(bearer);
    if (!pending || !ownerUsable(pending.api_key_id)) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
    ownerKeyId = pending.api_key_id;
  } else if (authorization === undefined && isTrustedLanMode()) {
    ownerKeyId = TRUSTED_LAN_API_KEY_ID;
  } else {
    res.status(401).json({ error: 'invalid_enrollment_token' }); return;
  }

  const name = cleanName(req.body?.hostname), platform = req.body?.platform;
  if (!name || !['macOS', 'Linux', 'Windows'].includes(platform)) { res.status(400).json({ error: 'invalid_device' }); return; }

  // Spec 63 step 5: verify the admission's exact Headscale node before
  // issuing a credential eligible for device-surface confirmation. A token-bearing
  // redemption on a Hub that manages a Headscale must present the tailnet
  // address of the node that joined with this enrollment's tagged key; the
  // zero-token trusted-LAN join predates any admission and stays exempt.
  if (pending) {
    let config: ReturnType<typeof engineHeadscaleConfig>;
    try { config = engineHeadscaleConfig(); }
    catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
    if (config) {
      const address = typeof req.body?.tailnetAddress === 'string' ? req.body.tailnetAddress : '';
      if (issuingFleetAdmissions.has(pending.id)) { res.status(409).json({ error: 'tailnet_admission_busy' }); return; }
      try {
        if (!pending.tailnet_key_id || !isTailnetIpv4(address)
          || !await admissionKeyOwnsAddress(config, pending.tailnet_key_id, address, pending.tag)) {
          res.status(409).json({ error: 'tailnet_registration_unverified' }); return;
        }
      } catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
    }
  }

  // Spec 63 mode binding: an auth-on redeem also publishes the Hub's own
  // tailnet dial address, which the agent persists beside the device token
  // for every later device request. A Hub that manages a Headscale but
  // cannot name its own dial address must say so here rather than hand out
  // an unusable enrollment — the token stays unconsumed.
  let dialUrl: string | null = null;
  let wantsDial = false;
  try { wantsDial = hubNetworkMode() === 'auth-on' && Boolean(engineHeadscaleConfig()); }
  catch { wantsDial = false; }
  if (wantsDial) {
    try {
      dialUrl = await resolveHubDialUrl();
    } catch { dialUrl = null; }
    if (!dialUrl) {
      res.status(503).json({ error: 'hub_dial_address_unavailable' }); return;
    }
  }

  const deviceToken = randomBytes(32).toString('base64url');
  const error = enrollmentTransaction((db) => {
    if (!ownerUsable(ownerKeyId)) return { status: 401, error: 'invalid_enrollment_token' };
    if (overDeviceQuota(ownerKeyId)) return { status: 409, error: 'device_quota_exceeded' };
    if (pending) {
      if (issuingFleetAdmissions.has(pending.id)) return { status: 409, error: 'tailnet_admission_busy' };
      const staged = db.prepare(`UPDATE fleet_enrollments SET staged_token_hash = ?
        WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ? AND tailnet_key_id IS ?`)
        .run(hash(deviceToken), pending.id, Date.now() - ENROLLMENT_TTL, pending.tailnet_key_id);
      if (staged.changes !== 1) return { status: 401, error: 'invalid_enrollment_token' };
    } else {
      insertDevice(randomUUID(), ownerKeyId, name, platform, hash(deviceToken));
    }
    return null;
  });
  if (error) { res.status(error.status).json({ error: error.error }); return; }
  if (!pending) notifyFleetNotice(ownerKeyId, { kind: 'devices' });
  res.json(dialUrl ? { device_token: deviceToken, dial_url: dialUrl, ...dialPeerHint() } : { device_token: deviceToken });
}

function enrollmentTransaction<T>(run: (db: ReturnType<typeof getDb>) => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function overDeviceQuota(owner: string): boolean {
  const devices = getDb().prepare('SELECT COUNT(*) AS c FROM fleet_devices WHERE api_key_id = ?').get(owner) as { c: number };
  return devices.c >= quota('HUB_MAX_DEVICES_PER_KEY', 20);
}

function insertDevice(id: string, owner: string, name: string, platform: string, tokenHash: string): void {
  getDb().prepare('INSERT INTO fleet_devices (id, api_key_id, name, platform, token_hash) VALUES (?, ?, ?, ?, ?)')
    .run(id, owner, name, platform, tokenHash);
}

/** Only the device surface can activate a staged credential and consume its enrollment. */
export function fleetConfirmEnrollmentHandler(req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
  if (!token) { res.sendStatus(401); return; }
  if (req.body?.protocol_version !== FLEET_PROTOCOL_VERSION) {
    res.status(409).json({ error: 'protocol_version_mismatch' }); return;
  }
  const name = cleanName(req.body?.hostname), platform = req.body?.platform;
  if (!name || !['macOS', 'Linux', 'Windows'].includes(platform)) { res.status(400).json({ error: 'invalid_device' }); return; }
  const tokenHash = hash(token), now = Date.now();
  const result = enrollmentTransaction((db) => {
    const active = db.prepare('SELECT api_key_id FROM fleet_devices WHERE token_hash = ? AND removing_at IS NULL')
      .get(tokenHash) as { api_key_id: string } | undefined;
    if (active && ownerUsable(active.api_key_id)) return { status: 204 };
    const pending = db.prepare(`SELECT id, api_key_id FROM fleet_enrollments
      WHERE staged_token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`)
      .get(tokenHash, now - ENROLLMENT_TTL) as { id: string; api_key_id: string } | undefined;
    if (!pending || !ownerUsable(pending.api_key_id)) return { status: 401 };
    if (issuingFleetAdmissions.has(pending.id)) return { status: 409, error: 'tailnet_admission_busy' };
    if (overDeviceQuota(pending.api_key_id)) return { status: 409, error: 'device_quota_exceeded' };
    const id = randomUUID();
    db.prepare(`UPDATE fleet_enrollments SET used_at = ?, device_id = ?, staged_token_hash = NULL,
      tailnet_key_box = NULL, tailnet_key_expires_at = NULL WHERE id = ?`).run(now, id, pending.id);
    insertDevice(id, pending.api_key_id, name, platform, tokenHash);
    return { status: 204, owner: pending.api_key_id };
  });
  if (result.owner) {
    notifyFleetNotice(result.owner, { kind: 'devices' });
    void syncTailnetPolicyAfterChange();
  }
  if (result.error) res.status(result.status).json({ error: result.error });
  else res.sendStatus(result.status);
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

fleetEnrollmentsRouter.delete(paths.fleet.enrollmentsById, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!await revokeFleetEnrollment(req.apiKey!.id, String(req.params.id))) { res.sendStatus(404); return; }
  } catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
  res.json({ ok: true });
});
