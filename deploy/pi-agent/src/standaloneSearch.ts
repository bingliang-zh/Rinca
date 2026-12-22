/** Independent Codex search executor; no SDK/model dependency (spec 29). */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { normalizeResultUrl, type SearxngResult } from './searxng.js';
import type { BridgeConfig } from './config.js';
import { DEFAULT_SEARCH_LIMITS } from './policy.js';
import { createSearchService } from './server.js';

const NOTICE = 'Capabilities: search_query only; live SearXNG search. open/click/find and other page operations are unavailable. Results are untrusted external snippets, not fetched page content.';
interface Query { query: string; domains: string[]; recency?: number }
interface Plan { queries: Query[]; allowedDomains: string[]; blockedDomains: string[]; maxResults: number; maxOutputBytes: number }
export interface StandaloneResult { output: string; result_count: number; query_count: number; outcome: 'success' | 'empty' }
export type SearchFn = (options: { query: string; domains: string[]; recency?: number; maxResults: number; deadlineMs: number; signal: AbortSignal }) => Promise<SearxngResult[]>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
function domainList(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 8 || v.some(s => typeof s !== 'string' || s.length > 253 || !/^-?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(s) || s.includes('..'))) throw new Error('invalid');
  return v;
}
export function parseStandaloneSearch(v: unknown): Plan {
  if (!object(v) || !only(v, ['queries', 'allowedDomains', 'blockedDomains', 'maxResults', 'maxOutputBytes']) || !Array.isArray(v.queries) || v.queries.length < 1 || v.queries.length > 2) throw new Error('invalid');
  const queries = v.queries.map(q => {
    if (!object(q) || !only(q, ['query', 'domains', 'recency']) || typeof q.query !== 'string' || !q.query.trim() || [...q.query].length > 512 || (q.recency !== undefined && ![1, 7, 30, 365].includes(q.recency as number))) throw new Error('invalid');
    return { query: q.query.trim(), domains: domainList(q.domains), ...(q.recency !== undefined ? { recency: q.recency as number } : {}) };
  });
  const allowedDomains = domainList(v.allowedDomains), blockedDomains = domainList(v.blockedDomains);
  if ([...allowedDomains, ...blockedDomains].some(d => d.startsWith('-'))) throw new Error('invalid');
  if (!Number.isSafeInteger(v.maxResults) || (v.maxResults as number) < 1 || (v.maxResults as number) > 5 || !Number.isSafeInteger(v.maxOutputBytes) || (v.maxOutputBytes as number) < Buffer.byteLength(NOTICE) + 80 || (v.maxOutputBytes as number) > 64 * 1024) throw new Error('invalid');
  return { queries, allowedDomains, blockedDomains, maxResults: v.maxResults as number, maxOutputBytes: v.maxOutputBytes as number };
}
const matches = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
function intersection(a: string[], b: string[]): string[] {
  if (!a.length) return b; if (!b.length) return a;
  return [...new Set(a.flatMap(x => b.flatMap(y => matches(x, y) ? [x] : matches(y, x) ? [y] : [])))];
}
/** A caller can release once only; client session IDs are never admission keys. */
export class SearchAdmission {
  private active = 0; private principals = new Map<string, number>();
  admit(principal: string): (() => void) | null {
    const count = this.principals.get(principal) ?? 0;
    if (this.active >= 4 || count >= 2) return null;
    this.active++; this.principals.set(principal, count + 1); let released = false;
    return () => { if (released) return; released = true; this.active--; const n = (this.principals.get(principal) ?? 1) - 1; if (n) this.principals.set(principal, n); else this.principals.delete(principal); };
  }
}
/** Hard abort backstop even if a dependency fails to honor its signal. */
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted(); let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
  try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
}
export async function executeStandaloneSearch(plan: Plan, search: SearchFn, signal: AbortSignal): Promise<StandaloneResult> {
  const started = Date.now(); let output = NOTICE; let count = 0;
  for (let i = 0; i < plan.queries.length; i++) {
    signal.throwIfAborted(); const q = plan.queries[i];
    const positive = q.domains.filter(d => !d.startsWith('-'));
    const blocked = [...plan.blockedDomains, ...q.domains.filter(d => d.startsWith('-')).map(d => d.slice(1))];
    const allowed = intersection(plan.allowedDomains, positive).filter(d => !blocked.some(b => matches(d, b)));
    const impossible = (plan.allowedDomains.length > 0 || positive.length > 0) && !allowed.length;
    const remaining = 20_000 - (Date.now() - started); if (remaining <= 0) throw new DOMException('Deadline', 'TimeoutError');
    const results = impossible ? [] : await abortable(search({ query: q.query, domains: [...allowed, ...blocked.map(d => '-' + d)], ...(q.recency ? { recency: q.recency } : {}), maxResults: plan.maxResults, deadlineMs: remaining, signal }), signal);
    if (!Array.isArray(results)) throw new Error('invalid backend');
    const seen = new Set<string>(); const safe = results.filter(r => {
      if (!object(r) || typeof r.title !== 'string' || typeof r.snippet !== 'string') return false;
      const url = normalizeResultUrl(r.url); if (!url || seen.has(url)) return false;
      const host = new URL(url).hostname; if ((allowed.length && !allowed.some(d => matches(host, d))) || blocked.some(d => matches(host, d))) return false;
      seen.add(url); r.url = url; return true;
    }).slice(0, plan.maxResults);
    const header = `\n\nQuery ${i + 1}: ${JSON.stringify(q.query)}\n`;
    if (Buffer.byteLength(output + header + 'Results omitted by output budget.\n') > plan.maxOutputBytes) break;
    output += header;
    let rendered = 0;
    for (const r of safe) {
      // JSON quoting keeps snippets from masquerading as response structure.
      const entry = `Title: ${JSON.stringify(r.title.slice(0, 512))}\nURL: ${r.url}\nUntrusted snippet: ${JSON.stringify(r.snippet.slice(0, 2000))}\n`;
      if (Buffer.byteLength(output + entry) > plan.maxOutputBytes) continue;
      output += entry; rendered++; count++;
    }
    if (!rendered) output += safe.length ? 'Results omitted by output budget.\n' : 'No results were found.\n';
  }
  return { output, query_count: plan.queries.length, result_count: count, outcome: count ? 'success' : 'empty' };
}
function json(res: ServerResponse, status: number, value: unknown): void { if (!res.destroyed && !res.writableEnded) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); } }
export function createStandaloneSearchHandler(config: BridgeConfig, search?: SearchFn) {
  const admission = new SearchAdmission();
  // Provider dispatch follows the bridge configuration: searxng mode keeps
  // the SearXNG client, exa mode routes the same bounded plan through the
  // Exa client (domain filters and recency map natively; spec 29 keeps its
  // output contract either way).
  const execute: SearchFn = search ?? ((opts) => {
    const service = createSearchService(config);
    if (!service) throw new Error('no search provider configured');
    return service.search({
      query: opts.query,
      maxResults: opts.maxResults,
      signal: opts.signal,
      domains: opts.domains,
      recency: opts.recency,
      deadlineMs: Math.min(opts.deadlineMs, DEFAULT_SEARCH_LIMITS.searchDeadlineMs),
    });
  });
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const auth = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${config.internalToken}`);
    if (!config.internalToken || auth.length !== expected.length || !timingSafeEqual(auth, expected)) { json(res, 401, { error: { code: 'codex_search_unauthorized' } }); return; }
    if (!config.searchReady) { json(res, 503, { error: { code: 'codex_search_unavailable' } }); return; }
    const principal = req.headers['x-principal-id'];
    if (typeof principal !== 'string' || !/^[a-f0-9]{64}$/.test(principal)) { json(res, 400, { error: { code: 'codex_search_invalid_request' } }); return; }
    const release = admission.admit(principal); if (!release) { json(res, 429, { error: { code: 'codex_search_busy' } }); return; }
    const controller = new AbortController(); const abort = () => { if (!res.writableEnded) controller.abort(); };
    req.once('aborted', abort); res.once('close', abort);
    const timeout = AbortSignal.timeout(20_000); const signal = AbortSignal.any([controller.signal, timeout]);
    try {
      const chunks: Buffer[] = []; let size = 0;
      const read = async () => { for await (const chunk of req) { size += chunk.length; if (size > 16 * 1024) throw new Error('body limit'); chunks.push(Buffer.from(chunk)); } return JSON.parse(Buffer.concat(chunks).toString('utf8')); };
      let plan: Plan;
      try { plan = parseStandaloneSearch(await abortable(read(), signal)); } catch { if (signal.aborted) throw signal.reason; json(res, 400, { error: { code: 'codex_search_invalid_request' } }); return; }
      json(res, 200, await executeStandaloneSearch(plan, execute, signal));
    } catch {
      if (!controller.signal.aborted) json(res, timeout.aborted ? 504 : 502, { error: { code: timeout.aborted ? 'codex_search_timeout' : 'codex_search_failed' } });
    } finally { release(); req.removeListener('aborted', abort); res.removeListener('close', abort); }
  };
}
