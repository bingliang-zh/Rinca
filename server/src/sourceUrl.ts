/**
 * Public source URL policy for persisted history and Agent preflight evidence.
 * Server and browser validators must remain behavior-compatible; see
 * `web/app/src/chat/agentSources.ts` and `deploy/pi-agent/src/searxng.ts`.
 */

// IPv4-mapped / v4-compatible IPv6 literals can encode loopback and RFC 1918
// addresses in a form that bypasses dotted-quad checks.
function expandIpv6Groups(host: string): string[] | null {
  if (host.includes(':::')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const side = (s: string): string[] | null => {
    if (s === '') return [];
    const parts = s.split(':');
    if (parts.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
    return parts.map((group) => '0'.repeat(4 - group.length) + group.toLowerCase());
  };
  if (halves.length === 1) {
    const groups = side(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = side(halves[0]);
  const right = side(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const groups: string[] = [...left];
  for (let i = left.length + right.length; i < 8; i += 1) groups.push('0000');
  return [...groups, ...right];
}

function ipv4FromV6Literal(host: string): string | null {
  if (!host.includes(':')) return null;
  const groups = expandIpv6Groups(host);
  if (!groups) return null;
  const mapped = groups.slice(0, 5).every((group) => group === '0000') && groups[5] === 'ffff';
  const compatible = groups.slice(0, 6).every((group) => group === '0000');
  if (!mapped && !compatible) return null;
  const hi = parseInt(groups[6], 16);
  const lo = parseInt(groups[7], 16);
  return `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
}

function isPrivateIpv4Dotted(dotted: string): boolean {
  return (
    dotted === '0.0.0.0' ||
    /^127\./.test(dotted) ||
    /^10\./.test(dotted) ||
    /^192\.168\./.test(dotted) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(dotted) ||
    /^169\.254\./.test(dotted)
  );
}

function isUnsafeSourceHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '::') return true;
  const mappedV4 = ipv4FromV6Literal(host);
  if (mappedV4 !== null && isPrivateIpv4Dotted(mappedV4)) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true;
  if (/^127\./.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^fe80:/i.test(host)) return true;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  return [
    'invalid', 'test', 'localhost', 'local', 'internal', 'example', 'lan', 'corp', 'arpa',
  ].includes(tld);
}

/** True only for public http(s) URLs without credentials or private hosts. */
export function isSafePublicSourceUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return !isUnsafeSourceHost(parsed.hostname);
}
