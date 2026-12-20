import { isIPv4 } from 'node:net';

/** Tailscale's default IPv4 allocation, 100.64.0.0/10. Reachability and ACLs
 * still come from the deployment's tailnet, not this range check. */
export function isTailnetIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}
