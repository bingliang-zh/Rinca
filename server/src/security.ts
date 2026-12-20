import * as crypto from 'crypto';

/**
 * Password hashing with scrypt + 16-byte salt.
 *
 * Storage format: `scrypt$<N>$<r>$<p>$<salt_hex>$<hash_hex>`
 * Legacy format (SHA-256, no salt): plain 64-char hex string.
 *
 * verifyPassword() accepts both so existing deployments keep working.
 * Callers should re-hash with hashPassword() on successful legacy login
 * and persist the upgraded value.
 */

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): { ok: boolean; legacy: boolean } {
  // Legacy unsalted SHA-256 (64 hex chars, no prefix)
  if (/^[0-9a-f]{64}$/i.test(stored)) {
    const candidate = crypto.createHash('sha256').update(password).digest();
    const storedBuf = Buffer.from(stored, 'hex');
    const ok = candidate.length === storedBuf.length && crypto.timingSafeEqual(candidate, storedBuf);
    return { ok, legacy: true };
  }

  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 6) return { ok: false, legacy: false };
    const N = parseInt(parts[1]!, 10);
    const r = parseInt(parts[2]!, 10);
    const p = parseInt(parts[3]!, 10);
    const salt = Buffer.from(parts[4]!, 'hex');
    const expected = Buffer.from(parts[5]!, 'hex');
    const candidate = crypto.scryptSync(password, salt, expected.length, { N, r, p });
    const ok = candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
    return { ok, legacy: false };
  }

  return { ok: false, legacy: false };
}

/** Constant-time equality for two hex strings of the same length. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}
