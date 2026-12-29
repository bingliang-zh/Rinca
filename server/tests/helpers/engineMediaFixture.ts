import * as crypto from 'node:crypto';
import type { EngineMediaAnnouncement } from '../../src/engineHardwareFrames';

export async function registerPairedEngineMedia(input: {
  deviceId?: string;
  name?: string;
  origin: string;
  dataToken: string;
  media: EngineMediaAnnouncement[];
}) {
  const { getDb } = await import('../../src/db');
  const { attachEngineHardware } = await import('../../src/engineHardwareFrames');
  const deviceId = input.deviceId ?? crypto.randomUUID();
  const name = input.name ?? 'Rebecca';
  const now = Date.now();
  const db = getDb();
  const deviceToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');

  db.prepare(`
    INSERT INTO engine_enrollments (id, token_hash, name_hint, created_at, used_at, device_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(deviceId, `used:${deviceId}`, name, now, now, deviceId);

  db.prepare(`
    INSERT INTO engine_devices (id, enrollment_id, name, platform, token_hash, hardware_origin)
    VALUES (?, ?, ?, 'linux', ?, ?)
  `).run(deviceId, deviceId, name, tokenHash, input.origin.replace(/\/+$/, ''));

  db.prepare(`
    INSERT INTO self_host_endpoints (id, name, base_url, api_key, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `).run(`engine:${deviceId}`, name, input.origin.replace(/\/+$/, ''), input.dataToken, now, now);

  const session = attachEngineHardware(
    { deviceId, ownerId: 'admin' },
    deviceToken,
    () => {},
    () => {},
  );
  session.receive(JSON.stringify({
    v: 1,
    type: 'event',
    op: 'engine.capabilities',
    deviceName: name,
    monitor: true,
    control: true,
    engines: [],
    media: input.media,
  }));

  return {
    deviceId,
    close: () => session.close(),
  };
}
