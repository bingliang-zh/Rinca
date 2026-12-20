/**
 * Bridge configuration (spec 22 "Deployment Contract" and
 * docs/spec/01-runtime-auth-storage.md §Pi variables).
 *
 * The bridge is a private per-instance sidecar and never accepts a browser or
 * public URL. When `PI_SEARXNG_BASE_URL` is absent the web-search feature is
 * not configured for the instance: startup returns a disabled config
 * (`searxngBaseUrl: null`) so the process can stay up serving 503 instead of
 * crash-looping under `restart: unless-stopped` (deploy/SPEC.md Pi contract).
 * When a SearXNG URL IS configured, both it and a strong internal bearer
 * token are enforced at startup so a misconfigured bridge fails fast instead
 * of serving a weakened policy.
 */

import {
  DEFAULT_SEARCH_MAX_RETRIES,
} from './searxng.js';

export const PI_AGENT_DEFAULT_PORT = 4317;
/**
 * Listen on the Compose-facing interface so the Hub container can reach the
 * private sidecar at http://pi-agent:4317.
 */
export const PI_AGENT_DEFAULT_HOST = '0.0.0.0';
export const PI_AGENT_DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
export const PI_AGENT_DEFAULT_MAX_CONCURRENT_TURNS = 4;
export const PI_AGENT_DEFAULT_MAX_QUEUE = 16;

export const PI_AGENT_MAX_ACTIVE_PER_PRINCIPAL = 2;
export const PI_AGENT_DEFAULT_HARD_DEADLINE_GRACE_MS = 15_000;
export const PI_AGENT_INTERNAL_TOKEN_MIN_BYTES = 32;

export interface BridgeConfig {
  host: string;
  port: number;
  internalToken: string;
  /** `null` means web search is not configured: the bridge runs disabled. */
  searxngBaseUrl: string | null;
  maxConcurrentTurns: number;
  maxQueue: number;
  requestTimeoutMs: number;
  /**
   * Hard-deadline grace beyond `requestTimeoutMs`. The first deadline aborts
   * the turn; if the executor/compactor/SDK never settles after that abort,
   * the bridge force-emits the terminal SSE event and releases the admitted
   * slot at `requestTimeoutMs + hardDeadlineGraceMs` (review P2: turn
   * deadline must be a hard limit).
   */
  hardDeadlineGraceMs: number;
  /**
   * Internal retries per search for retryable failures (transport error,
   * per-attempt deadline, HTTP 5xx, non-JSON 2xx); 4xx, invalid config, and
   * aborts never retry. Retries share the search's own deadline.
   */
  searchMaxRetries: number;
}

function normalizeHttpUrl(raw: string, name: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`);
  }
  if (url.username || url.password) throw new Error(`${name} must not contain credentials`);
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
    // Loopback is permitted for local operator testing, mirroring the Hub's
    // own self-host handling. Private-network SearXNG back-ends are operator
    // choice; the bridge never lets model/user text pick the URL.
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

/** Parse bridge configuration from an environment object (injectable for tests). */
export function loadBridgeConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const searxngBaseUrlRaw = env.PI_SEARXNG_BASE_URL ?? '';
  const internalToken = env.PI_AGENT_INTERNAL_TOKEN ?? '';
  const base = {
    host: PI_AGENT_DEFAULT_HOST,
    port: PI_AGENT_DEFAULT_PORT,
    internalToken,
    maxConcurrentTurns: PI_AGENT_DEFAULT_MAX_CONCURRENT_TURNS,
    maxQueue: PI_AGENT_DEFAULT_MAX_QUEUE,
    requestTimeoutMs: PI_AGENT_DEFAULT_REQUEST_TIMEOUT_MS,
    hardDeadlineGraceMs: PI_AGENT_DEFAULT_HARD_DEADLINE_GRACE_MS,
    searchMaxRetries: DEFAULT_SEARCH_MAX_RETRIES,
  };
  // No SearXNG endpoint means the required agent capability is not configured.
  // Keep the bridge process up with an unready health response so Compose does
  // not crash-loop the sidecar; a present-but-malformed URL or a weak token is
  // a real misconfiguration and still fails fast.
  if (!searxngBaseUrlRaw.trim()) {
    return { ...base, searxngBaseUrl: null };
  }
  if (internalToken.length < PI_AGENT_INTERNAL_TOKEN_MIN_BYTES) {
    throw new Error(`PI_AGENT_INTERNAL_TOKEN must be at least ${PI_AGENT_INTERNAL_TOKEN_MIN_BYTES} bytes`);
  }
  return { ...base, searxngBaseUrl: normalizeHttpUrl(searxngBaseUrlRaw, 'PI_SEARXNG_BASE_URL') };
}


/**
 * Map the bridge's canonical SearXNG base URL onto the environment variable
 * the pi-web-access provider actually reads. pi-web-access resolves its SearXNG
 * URL from `SEARXNG_BASE_URL` (checked first) or its web-search config file —
 * never from `PI_SEARXNG_BASE_URL`. The bridge operator's only knob is
 * `PI_SEARXNG_BASE_URL` (=> `BridgeConfig.searxngBaseUrl`), so before any turn
 * starts we project that value onto `SEARXNG_BASE_URL` (review item #1 / P0:
 * production SearXNG connectivity). Cleanup of the tempdir is covered in
 * agentSession; an injectable env object keeps this pure and unit-testable.
 */
export function applySearxngEnv(
  config: Pick<BridgeConfig, 'searxngBaseUrl'>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (config.searxngBaseUrl === null) return;
  env.SEARXNG_BASE_URL = config.searxngBaseUrl;
}
