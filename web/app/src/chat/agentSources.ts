/** Source URL safety and transcript-tail helpers. */
import type { AgentHistoryInput, AgentHistoryMessage, AgentHistorySource } from "./agentTypes";

/** Browser-side defense in depth: only safe public HTTP(S) URLs are kept. */
// --- IPv4-mapped / v4-compatible IPv6 literals ---
// Keep this block in sync with deploy/pi-agent/src/searxng.ts.
// Node normalizes bracketed IPv4-mapped/compatible IPv6 hosts (e.g.
// `[::ffff:127.0.0.1]`, `[::192.168.1.1]`) into pure hex IPv6 literals such as
// `[::ffff:7f00:1]` / `[::c0a8:101]`, which slip past every dotted-quad check
// below. Expand the literal back to dotted IPv4 first so the private-range
// rules still apply.
function expandIpv6Groups(host: string): string[] | null {
  if (host.includes(':::')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const side = (s: string): string[] | null => {
    if (s === '') return [];
    const parts = s.split(':');
    if (parts.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
    return parts.map((g) => '0'.repeat(4 - g.length) + g.toLowerCase());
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
  // `::ffff:a.b.c.d` (IPv4-mapped) or the deprecated `::a.b.c.d` form.
  const mapped = groups.slice(0, 5).every((g) => g === '0000') && groups[5] === 'ffff';
  const compatible = groups.slice(0, 6).every((g) => g === '0000');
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
  // Unspecified IPv6, plus IPv4-mapped/compatible IPv6 collapsed to dotted IPv4
  // so the private-range rules still apply. Non-private mappings fall through
  // to the remaining literal checks (public IPv4 is equally allowed here).
  if (host === '::') return true;
  const mappedV4 = ipv4FromV6Literal(host);
  if (mappedV4 !== null && isPrivateIpv4Dotted(mappedV4)) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') return true;
  // RFC 1918 private ranges.
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)) return true;
  // Link-local (169.254.0.0/16) and loopback test ranges.
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true;
  if (/^127\./.test(host)) return true;
  // Unique-local (fc00::/7) and link-local IPv6.
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^fe80:/i.test(host)) return true;
  // Non-routable/reserved TLDs never resolve to a public endpoint.
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (
    tld === 'invalid' || tld === 'test' || tld === 'localhost' || tld === 'local' ||
    tld === 'internal' || tld === 'example' || tld === 'lan' || tld === 'corp' || tld === 'arpa'
  ) {
    return true;
  }
  return false;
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

/** Deduplicate result sources by URL (first wins); keeps only safe public URLs. */
export function dedupeSources(sources: AgentHistorySource[]): AgentHistorySource[] {
  const seen = new Set<string>();
  const out: AgentHistorySource[] = [];
  for (const source of sources) {
    if (!source || typeof source !== 'object' || !source.url) continue;
    if (!isSafePublicSourceUrl(source.url)) continue;
    if (seen.has(source.url)) continue;
    seen.add(source.url);
    out.push(source);
  }
  return out;
}

/**
 * Slice completed transcript messages (flat user/assistant alternation) to the
 * retained tail strictly after the checkpoint's covered prefix. The covered
 * count is clamped to the message length.
 */
export function sliceAgentHistory(
  messages: AgentHistoryInput[],
  covered: number,
): AgentHistoryMessage[] {
  const from = Math.max(0, Math.min(covered, messages.length));
  return messages.slice(from).map((message): AgentHistoryMessage => {
    if (message.role === 'assistant') {
      const sources = message.sources ? dedupeSources(message.sources) : [];
      return sources.length > 0
        ? { role: 'assistant', content: message.content, sources }
        : { role: 'assistant', content: message.content };
    }
    return { role: 'user', content: message.content };
  });
}
