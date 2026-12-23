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
import { searchSearxng, type SearxngResult } from './searxng.js';
import { searchExa } from './exa.js';
import { DEFAULT_SEARCH_LIMITS } from './policy.js';

/**
 * Provider-agnostic search service consumed by the turn driver and the
 * standalone Codex path; both SearXNG and Exa backends implement it.
 */
export interface SearchService {
  search(opts: {
    query: string;
    maxResults: number;
    signal: AbortSignal;
    /** Optional domain allow/exclude scoping ('-example.com' = exclude). */
    domains?: string[];
    /** Optional freshness window in days (1/7/30/365). */
    recency?: number;
    /** Optional per-search deadline override (standalone budgets). */
    deadlineMs?: number;
  }): Promise<SearxngResult[]>;
}

/** Shared deadline-carrying service wrappers (kept near their dispatch). */
export function createSearxngService(baseUrl: string, deadlineMs: number, maxRetries: number): SearchService {
  return {
    search: (opts) =>
      searchSearxng({
        baseUrl,
        query: opts.query,
        maxResults: opts.maxResults,
        ...(opts.domains ? { domains: opts.domains } : {}),
        ...(opts.recency !== undefined ? { recency: opts.recency } : {}),
        deadlineMs: opts.deadlineMs ?? deadlineMs,
        maxRetries,
        signal: opts.signal,
      }),
  };
}

export function createExaService(baseUrl: string, apiKey: string | null, deadlineMs: number, maxRetries: number): SearchService {
  return {
    search: (opts) =>
      searchExa({
        baseUrl,
        apiKey,
        query: opts.query,
        maxResults: opts.maxResults,
        ...(opts.domains ? { domains: opts.domains } : {}),
        ...(opts.recency !== undefined ? { recency: opts.recency } : {}),
        deadlineMs: opts.deadlineMs ?? deadlineMs,
        maxRetries,
        signal: opts.signal,
      }),
  };
}

/** Configured web-search backend. SearXNG remains the default. */
export type SearchProviderName = 'searxng' | 'exa';
export const SEARCH_PROVIDER_NAMES: readonly SearchProviderName[] = ['searxng', 'exa'];
export const PI_SEARCH_PROVIDER_ENV = 'PI_SEARCH_PROVIDER';
export const DEFAULT_EXA_BASE_URL = 'https://api.exa.ai';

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
  /** Which web-search backend the bridge runs (`PI_SEARCH_PROVIDER`). */
  searchProvider: SearchProviderName;
  /** `null` means web search is not configured: the bridge runs disabled. */
  searxngBaseUrl: string | null;
  /** Exa API key (`EXA_API_KEY`); omit for hosted MCP. */
  exaApiKey: string | null;
  /** Exa REST base URL (gateway override; default https://api.exa.ai). */
  exaBaseUrl: string;
  /** True when the selected provider has all required configuration. */
  searchReady: boolean;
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
  const providerRaw = (env[PI_SEARCH_PROVIDER_ENV] ?? '').trim().toLowerCase() || 'searxng';
  if (!(SEARCH_PROVIDER_NAMES as readonly string[]).includes(providerRaw)) {
    throw new Error(`${PI_SEARCH_PROVIDER_ENV} must be one of ${SEARCH_PROVIDER_NAMES.join(', ')}`);
  }
  const searchProvider = providerRaw as SearchProviderName;
  const exaApiKey = (env.EXA_API_KEY ?? '').trim() || null;
  const exaBaseUrlRaw = (env.PI_EXA_BASE_URL ?? '').trim();
  const base = {
    host: PI_AGENT_DEFAULT_HOST,
    port: PI_AGENT_DEFAULT_PORT,
    internalToken,
    maxConcurrentTurns: PI_AGENT_DEFAULT_MAX_CONCURRENT_TURNS,
    maxQueue: PI_AGENT_DEFAULT_MAX_QUEUE,
    requestTimeoutMs: PI_AGENT_DEFAULT_REQUEST_TIMEOUT_MS,
    hardDeadlineGraceMs: PI_AGENT_DEFAULT_HARD_DEADLINE_GRACE_MS,
    searchMaxRetries: DEFAULT_SEARCH_MAX_RETRIES,
    searchProvider,
    exaApiKey,
    exaBaseUrl: exaBaseUrlRaw ? normalizeHttpUrl(exaBaseUrlRaw, 'PI_EXA_BASE_URL') : DEFAULT_EXA_BASE_URL,
  };
  // Selected-provider readiness: searxng mode is ready iff PI_SEARXNG_BASE_URL
  // is present (unchanged); Exa uses hosted MCP unless a REST gateway is specified.
  // An unready bridge stays up with an unready health response so Compose
  // does not crash-loop the sidecar; a present-but-malformed URL, an unknown
  // provider name, or a weak token is a real misconfiguration and still fails
  // fast.
  if (searchProvider === 'exa') {
    if (!exaApiKey && exaBaseUrlRaw) {
      return { ...base, searxngBaseUrl: null, searchReady: false };
    }
    if (internalToken.length < PI_AGENT_INTERNAL_TOKEN_MIN_BYTES) {
      throw new Error(`PI_AGENT_INTERNAL_TOKEN must be at least ${PI_AGENT_INTERNAL_TOKEN_MIN_BYTES} bytes`);
    }
    return {
      ...base,
      searxngBaseUrl: searxngBaseUrlRaw.trim()
        ? normalizeHttpUrl(searxngBaseUrlRaw, 'PI_SEARXNG_BASE_URL')
        : null,
      searchReady: true,
    };
  }
  if (!searxngBaseUrlRaw.trim()) {
    return { ...base, searxngBaseUrl: null, searchReady: false };
  }
  if (internalToken.length < PI_AGENT_INTERNAL_TOKEN_MIN_BYTES) {
    throw new Error(`PI_AGENT_INTERNAL_TOKEN must be at least ${PI_AGENT_INTERNAL_TOKEN_MIN_BYTES} bytes`);
  }
  return { ...base, searxngBaseUrl: normalizeHttpUrl(searxngBaseUrlRaw, 'PI_SEARXNG_BASE_URL'), searchReady: true };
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


/**
 * Project the Exa key onto the environment pi-web-access reads for its Exa
 * provider (`EXA_API_KEY`). The value already lives in `process.env` (env_file
 * passes it in); this keeps the dependency explicit and testable, and mirrors
 * `applySearxngEnv` for the searxng path. The pi-web-access provider choice
 * itself is baked per-provider in the image and selected by the container
 * entrypoint from `PI_SEARCH_PROVIDER`.
 */
export function applyExaEnv(
  config: Pick<BridgeConfig, 'searchProvider' | 'exaApiKey'>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (config.searchProvider !== 'exa' || config.exaApiKey === null) return;
  env.EXA_API_KEY = config.exaApiKey;
}


/**
 * Provider-dispatched search service factory. Lives beside the config it
 * dispatches on so every consumer (turn driver, standalone Codex search)
 * shares one selection rule and no import cycle exists.
 */
export function createSearchService(
  config: BridgeConfig,
): { search(opts: {
    query: string;
    maxResults: number;
    signal: AbortSignal;
    domains?: string[];
    recency?: number;
    deadlineMs?: number;
  }): Promise<import('./searxng.js').SearxngResult[]> } | null {
  const deadlineMs = DEFAULT_SEARCH_LIMITS.searchDeadlineMs;
  if (config.searchProvider === 'exa' && config.searchReady) {
    return createExaService(config.exaBaseUrl, config.exaApiKey, deadlineMs, config.searchMaxRetries);
  }
  if (config.searchProvider === 'searxng' && config.searxngBaseUrl) {
    return createSearxngService(config.searxngBaseUrl, deadlineMs, config.searchMaxRetries);
  }
  return null;
}
