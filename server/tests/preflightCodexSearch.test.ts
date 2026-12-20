import { describe, it, expect, vi } from 'vitest';
import { runCodexSearchChecks } from '../src/preflightCodexSearch';
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
describe('Codex standalone search preflight', () => {
  it('discovers authorized Responses models and runs one public search without inference', async () => {
    const fetchImpl = vi.fn(async (url: any) => String(url).endsWith('/search/health') ? json({ ready: true }) : String(url).endsWith('/models') ? json({ data: [{ id: 'test', provider: 'self-host', supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }] }] }) : json({ output: 'Capabilities: search_query\nURL: https://openai.com/', results: [], encrypted_output: null }));
    const rows = await runCodexSearchChecks({ hubBaseUrl: 'http://hub', hubApiKey: 'private-key', fetchImpl });
    expect(rows.map(r => r.status)).toEqual(['pass', 'pass', 'pass']);
    expect(fetchImpl.mock.calls).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain('private-key');
  });
  it('skips dependent checks when private search is unready, independent of Pi SDK', async () => {
    const fetchImpl = vi.fn(async () => json({ ready: false }, 503));
    const rows = await runCodexSearchChecks({ hubBaseUrl: 'http://hub', hubApiKey: 'key', fetchImpl });
    expect(rows.map(r => r.status)).toEqual(['fail', 'skipped', 'skipped']); expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('fails a smoke with only a capability notice, never falsely claiming search success', async () => {
    const fetchImpl = vi.fn(async (url: any) => String(url).endsWith('/search/health') ? json({ ready: true }) : String(url).endsWith('/models') ? json({ data: [{ id: 'test', provider: 'self-host', supported_endpoints: [{ path: '/responses' }] }] }) : json({ output: 'Capabilities: search_query', results: [], encrypted_output: null }));
    const rows = await runCodexSearchChecks({ hubBaseUrl: 'http://hub', hubApiKey: 'key', fetchImpl });
    expect(rows[2].status).toBe('fail');
  });
});
