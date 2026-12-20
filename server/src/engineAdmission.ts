import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const HASH = /^[a-f0-9]{64}$/;

export function continuationHash(proof: string): string {
  return createHash('sha256').update('engine-admission-proof\0').update(proof).digest('hex');
}

export function verifiesContinuation(proof: string, expected: string): boolean {
  return HASH.test(expected) && timingSafeEqual(Buffer.from(continuationHash(proof), 'hex'), Buffer.from(expected, 'hex'));
}

function boxKey(proof: string): Buffer {
  return createHash('sha256').update('engine-admission-escrow\0').update(proof).digest();
}

// Only an authenticated holder of the continuation secret can reopen an
// unexpired, unconsumed grant after a lost response. Storage never has the
// usable Headscale key or the continuation secret in plaintext.
export function sealAdmission(key: string, proof: string, identity: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', boxKey(proof), iv);
  cipher.setAAD(Buffer.from(identity, 'utf8'));
  return Buffer.concat([iv, cipher.update(key, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function openAdmission(box: string, proof: string, identity: string): string {
  const payload = Buffer.from(box, 'base64url');
  if (payload.length < 29 || payload.length > 400) throw new Error('invalid_tailnet_admission');
  const cipher = createDecipheriv('aes-256-gcm', boxKey(proof), payload.subarray(0, 12));
  cipher.setAAD(Buffer.from(identity, 'utf8'));
  cipher.setAuthTag(payload.subarray(-16));
  return Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()]).toString('utf8');
}
