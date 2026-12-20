/** Admin-only explicit real-search check; no inference or Pi SDK probe. */
import { loadAgentConfig } from './agent';
import type { PreflightCheck, PreflightNode } from './preflight';
export const CODEX_SEARCH_PREFLIGHT_NODES: PreflightNode[] = [
  { id: 'service.codex-search.health', group: 'Extra services', label: 'Codex standalone search · Readiness' },
  { id: 'service.codex-search.models', group: 'Extra services', label: 'Codex standalone search · Authorized Responses model', parentId: 'service.codex-search.health' },
  { id: 'service.codex-search.smoke', group: 'Extra services', label: 'Codex standalone search · Real search smoke', parentId: 'service.codex-search.models' },
];
interface Options { hubBaseUrl: string; hubApiKey: string; fetchImpl?: typeof fetch; signal?: AbortSignal; onStart?: (n: PreflightNode) => void; onResult?: (r: PreflightCheck) => void }
export async function runCodexSearchChecks(options: Options): Promise<PreflightCheck[]> {
  const fetchImpl = options.fetchImpl ?? fetch; const rows: PreflightCheck[] = [];
  let model = '', provider = ''; let failed = false;
  for (let i = 0; i < CODEX_SEARCH_PREFLIGHT_NODES.length; i++) {
    options.signal?.throwIfAborted(); const node = CODEX_SEARCH_PREFLIGHT_NODES[i]; const started = Date.now();
    if (failed) { const row: PreflightCheck = { ...node, status: 'skipped', reason: 'Skipped because search prerequisite failed.', durationMs: 0 }; rows.push(row); options.onResult?.(row); continue; }
    options.onStart?.(node); let reason = ''; let status: 'pass' | 'fail' = 'pass';
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(i === 2 ? 25_000 : 5_000)]) : AbortSignal.timeout(i === 2 ? 25_000 : 5_000);
      if (i === 0) {
        const r = await fetchImpl(`${loadAgentConfig().baseUrl}/search/health`, { signal });
        if (!r.ok || (await r.json() as any)?.ready !== true) throw new Error();
        reason = 'Private search executor is ready; no inference or search ran.';
      } else if (i === 1) {
        const r = await fetchImpl(`${options.hubBaseUrl.replace(/\/$/, '')}/api/v1/models`, { headers: { authorization: `Bearer ${options.hubApiKey}` }, signal });
        if (!r.ok) throw new Error();
        const body: any = await r.json(); const row = Array.isArray(body?.data) ? body.data.find((m: any) => typeof m.id === 'string' && typeof m.provider === 'string' && Array.isArray(m.supported_endpoints) && m.supported_endpoints.some((e: any) => e.path === '/responses')) : null;
        if (!row) throw new Error(); model = row.id; provider = row.provider;
        reason = 'An authorized Responses model was discovered without inference.';
      } else {
        const r = await fetchImpl(`${options.hubBaseUrl.replace(/\/$/, '')}/api/${encodeURIComponent(provider)}/v1/alpha/search`, { method: 'POST', headers: { authorization: `Bearer ${options.hubApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'preflight-search', model, commands: { search_query: [{ q: 'OpenAI official website', domains: ['openai.com'] }], response_length: 'short' }, settings: { external_web_access: true }, max_output_tokens: 2000 }), signal });
        if (!r.ok) throw new Error(); const body: any = await r.json();
        if (typeof body.output !== 'string' || body.output.startsWith('CODEX_SEARCH_UNSUPPORTED:') || !/^URL: https:\/\/(?:[a-z0-9-]+\.)*openai\.com(?:\/|$)/m.test(body.output) || !Array.isArray(body.results) || body.encrypted_output !== null) throw new Error();
        reason = 'One bounded real query returned a safe source URL; no model tokens were spent.';
      }
    } catch { options.signal?.throwIfAborted(); status = 'fail'; failed = true; reason = 'Standalone search check failed; details and search content are redacted.'; }
    const row: PreflightCheck = { ...node, status, reason, durationMs: Date.now() - started }; rows.push(row); options.onResult?.(row);
  }
  return rows;
}
