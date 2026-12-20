/**
 * Bounded SearXNG JSON search client (spec 22 "Search Tool Policy").
 *
 * SearXNG is the only permitted search provider and the back-end URL is
 * operator-owned configuration; model/user text can never select a URL.
 * Result snippets and page metadata are untrusted data, never instructions.
 * The first release returns only title/URL/bounded snippet and never fetches
 * result pages.
 */

export interface SearxngResult {
  /** Stable deterministic id scoped to its assistant turn. */
  id: string;
  title: string;
  url: string; // safe public HTTP(S) URL
  snippet: string;
}

export interface SearxngSearchOptions {
  baseUrl: string;
  query: string;
  maxResults: number;
  /** Standalone search scoping, independently enforced on returned URLs too. */
  domains?: string[];
  recency?: number;
  /**
   * Total deadline for this search INCLUDING every internal retry attempt and
   * backoff; each attempt receives only the remaining budget, so a wedged
   * back-end can never stretch one search past this deadline.
   */
  deadlineMs: number;
  /**
   * Internal retries after the initial attempt for retryable failures only
   * (see RetryableSearxngError); 0 disables retrying. Defaults to
   * {@link DEFAULT_SEARCH_MAX_RETRIES} and is clamped to 0..3.
   */
  maxRetries?: number;
  signal?: AbortSignal;
}

/** Internal retries per search: initial attempt plus up to 3 retries. */
export const SEARCH_MAX_RETRIES_MIN = 0;
export const SEARCH_MAX_RETRIES_MAX = 3;
export const DEFAULT_SEARCH_MAX_RETRIES = 3;

/** A retry attempt starts only when at least this much shared budget remains. */
const MIN_RETRY_BUDGET_MS = 250;
/** Small doubling delay between attempts (50/100/200 ms), bounded by the budget. */
const RETRY_BACKOFF_BASE_MS = 50;

/**
 * A failure that another attempt of the same query may clear: a transport
 * error (network/DNS/connection reset), the per-attempt deadline, an HTTP 5xx
 * response, or a 2xx body that is not a SearXNG JSON object. HTTP 4xx,
 * invalid configuration, and a caller abort are never retryable.
 */
export class RetryableSearxngError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RetryableSearxngError';
  }
}

function isRetryableSearxngError(err: unknown): err is RetryableSearxngError {
  return err instanceof RetryableSearxngError;
}

/** Delay up to `ms`, resolving immediately if the signal aborts first. */
function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || !signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.pathname = url.pathname.replace(/\/+$/, '');
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

// --- IPv4-mapped / v4-compatible IPv6 literals ---
// Keep this block in sync with web/app/src/chat/agent.ts.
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

function isPrivateOrUnsafeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  // Unspecified IPv6, plus IPv4-mapped/compatible IPv6 collapsed to dotted IPv4
  // so the private-range rules still apply. Non-private mappings fall through
  // to the remaining literal checks (public IPv4 is equally allowed here).
  if (host === '::') return true;
  const mappedV4 = ipv4FromV6Literal(host);
  if (mappedV4 !== null && isPrivateIpv4Dotted(mappedV4)) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (host === '0.0.0.0') return true;
  // RFC 1918 private ranges.
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)) return true;
  // Link-local (169.254.0.0/16) and loopback test ranges.
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true;
  if (/^127\./.test(host)) return true;
  // Unique-local IPv6 (fc00::/7).
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^fe80:/i.test(host)) return true;
  // Reserved / non-routable TLDs (RFC 2606, RFC 6761, home.arpa). These can
  // never be globally routable public endpoints, so treat them as unsafe even
  // though they are not literal IP addresses (DNS rebinding / private corp
  // names would otherwise slip through).
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (
    tld === 'invalid' ||
    tld === 'test' ||
    tld === 'localhost' ||
    tld === 'local' ||
    tld === 'internal' ||
    tld === 'example' ||
    tld === 'lan' ||
    tld === 'corp' ||
    tld === 'arpa'
  ) {
    return true;
  }
  return false;
}

/** Safe public result URL predicate: http/https, no credentials, no private network. */
export function isSafePublicUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return !isPrivateOrUnsafeHost(url.hostname);
}

export function normalizeResultUrl(raw: unknown): string | null {
  if (!isSafePublicUrl(raw)) return null;
  const url = new URL(raw);
  url.hash = '';
  return url.toString();
}

/** Deterministic short stable id from a normalized URL. */
export function sourceIdForUrl(normalizedUrl: string): string {
  let hash = 0;
  for (let i = 0; i < normalizedUrl.length; i += 1) {
    hash = (hash * 31 + normalizedUrl.charCodeAt(i)) >>> 0;
  }
  return `s-${hash.toString(36)}`;
}

function boundedSnippet(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  // Bound snippet to 4 KiB to keep model-facing output bounded even when a
  // SearXNG back-end misbehaves.
  return Buffer.byteLength(trimmed, 'utf8') <= 4096 ? trimmed : trimmed.slice(0, 1024);
}

/**
 * Run one SearXNG JSON query with internal retry (spec 22 "Limits"). Throws
 * on the final transport/deadline failure so the orchestrator can fail the
 * turn explicitly under the attempted-search rule. A successful search
 * returning zero results is not a transport failure.
 */
export async function searchSearxng(options: SearxngSearchOptions): Promise<SearxngResult[]> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (!baseUrl) throw new Error('SearXNG base URL is invalid or missing');
  if (!options.query.trim()) throw new Error('SearXNG query must be non-empty');
  if (!Number.isInteger(options.maxResults) || options.maxResults < 1 || options.maxResults > 20) {
    throw new Error('maxResults must be an integer between 1 and 20');
  }
  const url = new URL('/search', baseUrl);
  const filters = options.domains ?? [];
  const positive = filters.filter(d => !d.startsWith('-'));
  const negative = filters.filter(d => d.startsWith('-')).map(d => `-site:${d.slice(1)}`);
  const scopedQuery = [options.query, ...(positive.length ? [`(${positive.map(d => `site:${d}`).join(' OR ')})`] : []), ...negative].join(' ');
  url.searchParams.set('q', scopedQuery);
  if (options.recency !== undefined) {
    const range = ({ 1: 'day', 7: 'week', 30: 'month', 365: 'year' } as Record<number, string>)[options.recency];
    if (!range) throw new Error('Invalid recency');
    url.searchParams.set('time_range', range);
  }
  url.searchParams.set('format', 'json');

  const requested = options.maxRetries;
  const maxRetries = typeof requested === 'number' && Number.isInteger(requested)
    ? Math.min(SEARCH_MAX_RETRIES_MAX, Math.max(SEARCH_MAX_RETRIES_MIN, requested))
    : DEFAULT_SEARCH_MAX_RETRIES;

  // Retries share the search's deadline: every attempt and backoff receives
  // only the remaining budget, and a retry starts only when the budget can
  // still carry it (spec 22 "Limits").
  const startedAt = Date.now();
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    // An abort anywhere (before or between attempts) stops the search now.
    if (options.signal?.aborted) {
      throw lastError instanceof Error
        ? lastError
        : Object.assign(new Error('SearXNG search aborted'), { name: 'AbortError' });
    }
    const remaining = options.deadlineMs - (Date.now() - startedAt);
    if (attempt > 0 && remaining < MIN_RETRY_BUDGET_MS) break;
    try {
      return await performSearchAttempt(url, Math.max(1, remaining), options.maxResults, options.signal);
    } catch (err: unknown) {
      // A caller abort is a deliberate stop: surface it, retry nothing.
      if (options.signal?.aborted) throw err;
      lastError = err;
      if (!isRetryableSearxngError(err) || attempt === maxRetries) throw err;
      // The backoff may only consume budget that is still left after this
      // attempt, so the search itself can never run past its deadline.
      const afterRemaining = options.deadlineMs - (Date.now() - startedAt);
      const backoffMs = Math.min(
        RETRY_BACKOFF_BASE_MS * 2 ** attempt,
        Math.max(0, afterRemaining - MIN_RETRY_BUDGET_MS),
      );
      if (backoffMs > 0) await sleepMs(backoffMs, options.signal);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('SearXNG search failed');
}

/**
 * One SearXNG JSON query attempt under its own (remaining) deadline. Throws a
 * RetryableSearxngError for failures a fresh attempt may clear; any other
 * error is terminal for this search.
 */
async function performSearchAttempt(
  url: URL,
  attemptDeadlineMs: number,
  maxResults: number,
  callerSignal: AbortSignal | undefined,
): Promise<SearxngResult[]> {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, attemptDeadlineMs));
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal,
      redirect: 'follow',
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new RetryableSearxngError('SearXNG search timed out', { cause: err });
    }
    throw new RetryableSearxngError(
      `SearXNG transport failure: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!response.ok) {
    // 5xx (including 502/504 from frontends) may clear on a fresh attempt;
    // a 4xx is a stable rejection and must fail fast.
    if (response.status >= 500) {
      throw new RetryableSearxngError(`SearXNG returned HTTP ${response.status}`);
    }
    throw new Error(`SearXNG returned HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RetryableSearxngError('SearXNG returned an invalid JSON response');
  }
  // A valid SearXNG JSON payload is a JSON object; any other shape (a bare
  // string, number, array, or HTML error page parsed weakly) is treated as an
  // invalid response rather than silently returning zero results.
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RetryableSearxngError('SearXNG returned an invalid JSON response');
  }
  if (!Array.isArray((body as { results?: unknown }).results)) {
    throw new RetryableSearxngError('SearXNG returned an invalid result list');
  }
  const results: SearxngResult[] = [];
  const seen = new Set<string>();
  const rawResults = Array.isArray((body as { results?: unknown }).results)
    ? (body as { results: Array<{ title?: unknown; url?: unknown; content?: unknown }> }).results
    : [];
  for (const raw of rawResults) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as { title?: unknown; url?: unknown; content?: unknown };
    const normalizedUrl = normalizeResultUrl(entry.url);
    if (!normalizedUrl) continue;
    if (seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);
    results.push({
      id: sourceIdForUrl(normalizedUrl),
      title: typeof entry.title === 'string' ? entry.title.trim().slice(0, 512) : '',
      url: normalizedUrl,
      snippet: boundedSnippet(entry.content),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}
