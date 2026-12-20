import { loadToken } from './api';

// Synchronous SHA-256 keeps the local-first history APIs synchronous without
// persisting the bearer token in cache names. Legacy unscoped data is not
// adopted: its owner cannot be established safely.
export function historyCacheScope(token = loadToken() ?? ''): string {
  if (!token) return 'trusted-lan';
  const bytes = new TextEncoder().encode(token);
  const size = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(size);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(size - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(size - 4, bytes.length * 8);
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n++) {
    if (!primes.some((p) => p * p <= n && n % p === 0)) primes.push(n);
  }
  const h = primes.slice(0, 8).map((p) => (Math.sqrt(p) % 1 * 0x100000000) >>> 0);
  const k = primes.map((p) => (Math.cbrt(p) % 1 * 0x100000000) >>> 0);
  const rot = (v: number, n: number) => (v >>> n) | (v << (32 - n));
  for (let offset = 0; offset < size; offset += 64) {
    const w = new Uint32Array(64);
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      w[i] = w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, z] = h;
    for (let i = 0; i < 64; i++) {
      const t = (z + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) >>> 0;
      const u = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      z = g; g = f; f = e; e = (d + t) >>> 0; d = c; c = b; b = a; a = (t + u) >>> 0;
    }
    [a, b, c, d, e, f, g, z].forEach((v, i) => { h[i] = (h[i] + v) >>> 0; });
  }
  return h.map((v) => v.toString(16).padStart(8, '0')).join('');
}

export function scopedHistoryKey(base: string): string {
  return `${base}.${historyCacheScope()}`;
}
