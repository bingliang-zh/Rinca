/**
 * Bounded Exa Search API client (spec 22 "Search Tool Policy", Exa revision).
 *
 * Exa is a hosted search provider, so — unlike SearXNG — every query leaves
 * the LAN and the endpoint is a fixed public API chosen by the operator
 * (hosted MCP or keyed REST via `PI_EXA_BASE_URL`); model/user text can never
 * select a URL. Results are normalized through the SAME public-URL and
 * snippet guards as `searxng.ts`, and returned with the same
 * title/URL/bounded-snippet shape: result pages are never fetched here.
 * The transport mirrors `searchSearxng`: one shared deadline across an initial
 * attempt plus bounded retries, retryable only for transport errors, the
 * per-attempt deadline, HTTP 5xx, and a 2xx body that is not a valid Exa
 * JSON shape. A successful search returning zero results is NOT a transport
 * failure.
 */

import {
  DEFAULT_SEARCH_MAX_RETRIES,
  MIN_RETRY_BUDGET_MS,
  RETRY_BACKOFF_BASE_MS,
  RetryableSearchError,
  boundedSnippet,
  isRetryableSearchError,
  sleepMs,
} from './searchCommon.js';
import {
  normalizeResultUrl,
  sourceIdForUrl,
  type SearxngResult,
} from './searxng.js';

export interface ExaSearchOptions {
  baseUrl: string;
  apiKey: string | null;
  query: string;
  maxResults: number;
  /** Domain allow ('example.com') / exclude ('-example.com') filters. */
  domains?: string[];
  /** Freshness window in days: 1/7/30/365, matching the SearXNG client. */
  recency?: number;
  /** Total deadline INCLUDING every retry attempt and backoff. */
  deadlineMs: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

/** Map the policy's day-based recency onto Exa's published-date floor. */
function startPublishedDateFor(recency: number | undefined): string | undefined {
  if (recency === undefined) return undefined;
  const days = ({ 1: 1, 7: 7, 30: 30, 365: 365 } as Record<number, number>)[recency];
  if (!days) throw new Error('Invalid recency');
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Run one Exa search with internal retry. Throws on the final
 * transport/deadline failure so the orchestrator fails the turn explicitly
 * under the attempted-search rule.
 */
export async function searchExa(options: ExaSearchOptions): Promise<SearxngResult[]> {
  let url: URL;
  try {
    url = new URL('/search', options.baseUrl.trim());
  } catch {
    throw new Error('Exa base URL is invalid or missing');
  }
  if (url.username || url.password) throw new Error('Exa base URL must not contain credentials');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  if (!options.query.trim()) throw new Error('Exa query must be non-empty');
  if (!Number.isInteger(options.maxResults) || options.maxResults < 1 || options.maxResults > 20) {
    throw new Error('maxResults must be an integer between 1 and 20');
  }
  let body: Record<string, unknown> = {
    query: options.query.trim(),
    numResults: options.maxResults,
    // Keyword+neural retrieval against Exa's index; no page contents fetched.
    type: 'auto',
    text: false,
    context: { maxCharacters: 2000 },
  };
  const filters = options.domains ?? [];
  const include = filters.filter((d) => !d.startsWith('-')).map((d) => d.trim().toLowerCase());
  const exclude = filters.filter((d) => d.startsWith('-')).map((d) => `-${d.slice(1).trim().toLowerCase()}`);
  const domainFilters = [...include, ...exclude];
  if (domainFilters.length) body.domainFilters = domainFilters;
  const since = startPublishedDateFor(options.recency);
  if (since) body.startPublishedDate = since;

  if (!options.apiKey) {
    const tool = 'web_search_advanced_exa';
    url = new URL(`https://mcp.exa.ai/mcp?tools=${tool}`);
    const args = {
      query: body.query, numResults: options.maxResults, textMaxCharacters: 2000,
      includeDomains: include.length ? include : undefined,
      excludeDomains: exclude.length ? exclude.map(domain => domain.slice(1)) : undefined,
      startPublishedDate: since,
    };
    body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } };
  }

  const requested = options.maxRetries;
  const maxRetries = typeof requested === 'number' && Number.isInteger(requested)
    ? Math.min(3, Math.max(0, requested))
    : DEFAULT_SEARCH_MAX_RETRIES;

  const startedAt = Date.now();
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal?.aborted) {
      throw lastError instanceof Error
        ? lastError
        : Object.assign(new Error('Exa search aborted'), { name: 'AbortError' });
    }
    const remaining = options.deadlineMs - (Date.now() - startedAt);
    if (attempt > 0 && remaining < MIN_RETRY_BUDGET_MS) break;
    try {
      return await performExaAttempt(url, body, options.apiKey, Math.max(1, remaining), options.maxResults, options.signal);
    } catch (err: unknown) {
      if (options.signal?.aborted) throw err;
      lastError = err;
      if (!isRetryableSearchError(err) || attempt === maxRetries) throw err;
      const afterRemaining = options.deadlineMs - (Date.now() - startedAt);
      const backoffMs = Math.min(
        RETRY_BACKOFF_BASE_MS * 2 ** attempt,
        Math.max(0, afterRemaining - MIN_RETRY_BUDGET_MS),
      );
      if (backoffMs > 0) await sleepMs(backoffMs, options.signal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Exa search failed');
}

/** One Exa attempt under its own (remaining) deadline. */
async function performExaAttempt(
  url: URL,
  body: Record<string, unknown>,
  apiKey: string | null,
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
      method: 'POST',
      headers: {
        accept: apiKey ? 'application/json' : 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'follow',
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new RetryableSearchError('Exa search timed out', { cause: err });
    }
    throw new RetryableSearchError(
      `Exa transport failure: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!response.ok) {
    // 429/5xx may clear on a fresh attempt (shared free-tier quota especially);
    // other 4xx (bad key, bad body) are stable rejections and fail fast.
    if (response.status >= 500 || response.status === 429) {
      throw new RetryableSearchError(`Exa returned HTTP ${response.status}`);
    }
    throw new Error(`Exa returned HTTP ${response.status}`);
  }
  let payload: unknown;
  try {
    if (apiKey) {
      payload = await response.json();
    } else {
      const text = await response.text();
      const event = text.split(/\r?\n/).find(line => line.startsWith('data:'));
      const rpc = JSON.parse(event ? event.slice(5) : text);
      if (rpc.error || rpc.result?.isError) throw new Error('Exa MCP error');
      payload = JSON.parse(rpc.result.content[0].text);
    }
  } catch {
    throw new RetryableSearchError('Exa returned an invalid JSON response');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RetryableSearchError('Exa returned an invalid JSON response');
  }
  // Exa returns results under `web` (current API) or `results` (legacy).
  const container = payload as { web?: unknown; results?: unknown };
  const rawList = Array.isArray(container.web)
    ? container.web
    : Array.isArray(container.results) ? container.results : null;
  if (rawList === null) {
    throw new RetryableSearchError('Exa returned an invalid result list');
  }
  const results: SearxngResult[] = [];
  const seen = new Set<string>();
  for (const raw of rawList as Array<{ url?: unknown; title?: unknown; text?: unknown; publishedDate?: unknown; author?: unknown }>) {
    if (!raw || typeof raw !== 'object') continue;
    const normalizedUrl = normalizeResultUrl(raw.url);
    if (!normalizedUrl || seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);
    // Exa search results carry no snippet by default; `context` (or legacy
    // `text`) supplies bounded extractive context when present.
    const snippetSource = typeof raw.text === 'string' ? raw.text : '';
    results.push({
      id: sourceIdForUrl(normalizedUrl),
      title: typeof raw.title === 'string' ? raw.title.trim().slice(0, 512) : '',
      url: normalizedUrl,
      snippet: boundedSnippet(snippetSource),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}
