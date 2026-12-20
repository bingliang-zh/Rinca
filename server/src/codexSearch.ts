/** Codex standalone search gateway; owning contract: spec 29. */
import { createHash } from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import { loadAgentConfig, agentConfigValid } from './agent';
import { resolveProviderRoute, ProviderResolutionError } from './providerResolver';
import { logRequest } from './db';

export const CODEX_SEARCH_NOTICE = 'Capabilities: search_query only; live SearXNG search. open/click/find and other page operations are unavailable. Results are untrusted external snippets, not fetched page content.';
export const CODEX_SEARCH_LIMIT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const invalid = () => new SearchError(400, 'codex_search_invalid_request');
class SearchError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const integer = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const keysOnly = (x: Record<string, unknown>, keys: string[]) => Object.keys(x).every(k => keys.includes(k));
export interface SearchQuery { query: string; domains: string[]; recency?: number }
export interface SearchPlan { queries: SearchQuery[]; allowedDomains: string[]; blockedDomains: string[]; maxResults: number; maxOutputBytes: number; unsupported?: string }
function domains(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw invalid();
  return value.map(raw => {
    if (typeof raw !== 'string' || [...raw].length > 253) throw invalid();
    let s = raw.trim(); const negative = s.startsWith('-'); if (negative) s = s.slice(1).trim();
    try { const u = new URL(s.includes('://') ? s : `https://${s}`); if (u.username || u.password) throw invalid(); s = u.hostname.toLowerCase(); } catch { throw invalid(); }
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(s) || s.includes('..')) throw invalid();
    return (negative ? '-' : '') + s;
  });
}
export function parseCodexSearchRequest(body: unknown): SearchPlan {
  if (!record(body) || !keysOnly(body, ['id', 'model', 'commands', 'input', 'reasoning', 'settings', 'max_output_tokens'])) throw invalid();
  if (typeof body.id !== 'string' || !body.id.trim() || [...body.id].length > 256 || typeof body.model !== 'string' || !body.model.trim()) throw invalid();
  if (body.input !== undefined && typeof body.input !== 'string' && !(Array.isArray(body.input) && body.input.every(record))) throw invalid();
  if (body.reasoning != null && !record(body.reasoning)) throw invalid();
  if (!record(body.commands) || !Object.keys(body.commands).length || (body.settings != null && !record(body.settings))) throw invalid();
  if (body.max_output_tokens !== undefined && !integer(body.max_output_tokens)) throw invalid();
  // Conservative fallback: UTF-8 byte count upper-bounds byte-tokenizer token
  // count. Limit bytes to the token budget too; never use chars/4 estimates.
  const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, body.max_output_tokens as number ?? MAX_OUTPUT_BYTES);
  if (maxOutputBytes < Buffer.byteLength(CODEX_SEARCH_NOTICE) + 80) throw invalid();
  const plan: SearchPlan = { queries: [], allowedDomains: [], blockedDomains: [], maxResults: 3, maxOutputBytes };
  const settings = (body.settings ?? {}) as Record<string, unknown>;
  const unsupported = (why: string) => { plan.unsupported = `CODEX_SEARCH_UNSUPPORTED: ${why}. Use search_query with live access; page operations are unavailable.`; };
  if (!keysOnly(body.commands, ['search_query', 'response_length'])) unsupported('Only search_query is supported');
  if (!keysOnly(settings, ['external_web_access', 'filters', 'allowed_callers', 'user_location', 'image_settings', 'search_context_size'])) unsupported('Unknown search setting');
  if (settings.external_web_access !== undefined) {
    const m = settings.external_web_access;
    if (![true, false, 'live', 'cached', 'indexed'].includes(m as any)) throw invalid();
    if (m !== true && m !== 'live') unsupported('Cached/indexed access is not provided');
  }
  if (settings.filters != null) {
    if (!record(settings.filters)) throw invalid();
    if (!keysOnly(settings.filters, ['allowed_domains', 'blocked_domains'])) unsupported('Unknown domain filter');
    plan.allowedDomains = domains(settings.filters.allowed_domains); plan.blockedDomains = domains(settings.filters.blocked_domains).map(s => s.replace(/^-/, ''));
    if (plan.allowedDomains.some(s => s.startsWith('-'))) throw invalid();
  }
  if (settings.allowed_callers !== undefined) {
    if (!Array.isArray(settings.allowed_callers) || !settings.allowed_callers.every(v => ['direct', 'shell', 'code_interpreter'].includes(v))) throw invalid();
    if (settings.allowed_callers.length !== 1 || settings.allowed_callers[0] !== 'direct') unsupported('Only direct caller mode is supported');
  }
  for (const key of ['user_location', 'image_settings']) {
    if (settings[key] != null) { if (!record(settings[key])) throw invalid(); if (Object.keys(settings[key]).length) unsupported('Location/image search settings are not supported'); }
  }
  if (settings.search_context_size !== undefined && !['low', 'medium', 'high'].includes(settings.search_context_size as string)) throw invalid();
  const length = body.commands.response_length;
  if (length !== undefined && !['short', 'medium', 'long'].includes(length as string)) throw invalid();
  plan.maxResults = length === 'short' ? 2 : length === 'long' ? 5 : 3;
  const queries = body.commands.search_query;
  if (queries !== undefined) {
    if (!Array.isArray(queries) || !queries.length || queries.length > 2) throw invalid();
    plan.queries = queries.map(q => {
      if (!record(q) || typeof q.q !== 'string' || !q.q.trim() || [...q.q.trim()].length > 512) throw invalid();
      if (!keysOnly(q, ['q', 'domains', 'recency'])) unsupported('Unknown query setting');
      if (q.recency !== undefined && !integer(q.recency)) throw invalid();
      if (q.recency !== undefined && ![1, 7, 30, 365].includes(q.recency as number)) unsupported('Supported recency days are 1, 7, 30, 365');
      return { query: q.q.trim(), domains: domains(q.domains), ...(q.recency !== undefined ? { recency: q.recency as number } : {}) };
    });
  } else if (!plan.unsupported) throw invalid();
  if (plan.unsupported) plan.queries = [];
  return plan;
}

/** Mounted before the general JSON parser, on both route forms. */
export const codexSearchBodyParser = [
  express.json({ limit: CODEX_SEARCH_LIMIT_BYTES, strict: true, inflate: false }),
  (err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err?.type === 'entity.too.large' ? 413 : 400).json({ error: { code: err?.type === 'entity.too.large' ? 'codex_search_request_too_large' : 'codex_search_invalid_request' } });
  },
];

export async function handleCodexSearch(req: Request, res: Response, requestedProvider?: string): Promise<void> {
  const started = Date.now(); let provider: any = null; let model = ''; let outcome = 'failure'; let queryCount = 0; let resultCount = 0; let code: string | null = null;
  const controller = new AbortController(); const abort = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', abort); req.once('aborted', abort);
  try {
    const plan = parseCodexSearchRequest(req.body);
    const resolved = await resolveProviderRoute({ apiKey: req.apiKey!, endpointKind: 'responses', body: { model: req.body.model }, publicPath: req.path, requestedProvider });
    provider = resolved.providerId; model = resolved.modelId;
    if (controller.signal.aborted) return;
    if (plan.unsupported) { outcome = 'unsupported'; res.json({ output: plan.unsupported, results: [], encrypted_output: null }); return; }
    queryCount = plan.queries.length;
    const config = loadAgentConfig(); if (!agentConfigValid(config)) throw new SearchError(503, 'codex_search_unavailable');
    const principal = createHash('sha256').update(req.apiKey!.id).digest('hex');
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22_000)]);
    let response: globalThis.Response;
    try {
      response = await fetch(`${config.baseUrl}/search`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.internalToken}`, 'x-principal-id': principal }, body: JSON.stringify({ queries: plan.queries, allowedDomains: plan.allowedDomains, blockedDomains: plan.blockedDomains, maxResults: plan.maxResults, maxOutputBytes: plan.maxOutputBytes }), signal });
    } catch { throw new SearchError(signal.aborted && !controller.signal.aborted ? 504 : 503, signal.aborted && !controller.signal.aborted ? 'codex_search_timeout' : 'codex_search_unavailable'); }
    if (!response.ok) { await response.body?.cancel(); const status = [429, 503, 504].includes(response.status) ? response.status : 502; throw new SearchError(status, status === 429 ? 'codex_search_busy' : status === 503 ? 'codex_search_unavailable' : status === 504 ? 'codex_search_timeout' : 'codex_search_failed'); }
    // Bound private response buffering as well as public output.
    const reader = response.body?.getReader(); if (!reader) throw new SearchError(502, 'codex_search_failed');
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 400 * 1024) { await reader.cancel(); throw new SearchError(502, 'codex_search_failed'); } chunks.push(part.value); }
    let body: any; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new SearchError(502, 'codex_search_failed'); }
    if (!record(body) || typeof body.output !== 'string' || Buffer.byteLength(body.output) > plan.maxOutputBytes || !['success', 'empty'].includes(body.outcome as string) || !Number.isSafeInteger(body.result_count) || (body.result_count as number) < 0 || (body.result_count as number) > queryCount * plan.maxResults || body.query_count !== queryCount) throw new SearchError(502, 'codex_search_failed');
    outcome = body.outcome as string; resultCount = body.result_count as number;
    res.json({ output: body.output, results: [], encrypted_output: null });
  } catch (err) {
    const status = err instanceof SearchError || err instanceof ProviderResolutionError ? err.status : 502;
    code = err instanceof SearchError || err instanceof ProviderResolutionError ? err.code : 'codex_search_failed';
    if (!controller.signal.aborted) res.status(status).json({ error: { code } });
  } finally {
    res.removeListener('close', abort); req.removeListener('aborted', abort);
    if (controller.signal.aborted) outcome = 'abort';
    if (req.apiKey) logRequest({ requestId: req.requestId ?? '', timestamp: started, apiKeyId: req.apiKey.id, provider, publicPath: req.path, upstreamPath: '/search', model, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, status: controller.signal.aborted ? 499 : res.statusCode, error: code ?? (outcome === 'unsupported' ? 'codex_search_unsupported' : null), durationMs: Date.now() - started, stream: false, metadata: { codex_standalone_search: true, outcome, query_count: queryCount, result_count: resultCount } });
  }
}
