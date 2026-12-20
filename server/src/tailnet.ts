import { isIPv4 } from 'node:net';

/** Tailscale's default IPv4 allocation, 100.64.0.0/10. Reachability and ACLs
 * still come from the deployment's tailnet, not this range check. */
export function isTailnetIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

/** RFC 1918 private spaces — the address shapes an auth-off (trusted-LAN)
 * Hub accepts for a declared engine data plane (spec 63 mode binding). */
export function isLanIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
