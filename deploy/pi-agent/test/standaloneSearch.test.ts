import { describe, it, expect, vi } from 'vitest';
import { executeStandaloneSearch, parseStandaloneSearch, SearchAdmission } from '../src/standaloneSearch.js';
const payload = (domains = ['example.com']) => ({ queries: [{ query: 'test', domains, recency: 7 }], allowedDomains: ['sub.example.com'], blockedDomains: ['blocked.sub.example.com'], maxResults: 3, maxOutputBytes: 2000 });
describe('standalone search executor', () => {
  it('intersects filters, removes unsafe/excluded results, never does model work', async () => {
    const search = vi.fn(async () => [
      { title: 'good', url: 'https://sub.example.com/a', snippet: 'ok', id: '1' },
      { title: 'bad', url: 'https://blocked.sub.example.com/a', snippet: 'bad', id: '2' },
      { title: 'suffix', url: 'https://evilexample.com/a', snippet: 'bad', id: '3' },
      { title: 'private', url: 'http://127.0.0.1/a', snippet: 'bad', id: '4' },
    ]);
    const r = await executeStandaloneSearch(parseStandaloneSearch(payload()), search, new AbortController().signal);
    expect(r.result_count).toBe(1); expect(r.output).toContain('https://sub.example.com/a'); expect(r.output).not.toContain('evilexample');
    expect(search.mock.calls[0][0]).toMatchObject({ recency: 7, domains: ['sub.example.com', '-blocked.sub.example.com'] });
  });
  it('empty filter intersection makes no backend call', async () => {
    const search = vi.fn(); const r = await executeStandaloneSearch(parseStandaloneSearch(payload(['other.com'])), search, new AbortController().signal);
    expect(search).not.toHaveBeenCalled(); expect(r.outcome).toBe('empty');
  });
  it('bounded output stays UTF-8 valid and includes capability notice', async () => {
    const p = parseStandaloneSearch({ ...payload(), maxOutputBytes: 300 });
    const r = await executeStandaloneSearch(p, async () => [{ id: '1', url: 'https://sub.example.com', title: '中文'.repeat(1000), snippet: 'x'.repeat(5000) }], new AbortController().signal);
    expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(300); expect(r.output).toContain('search_query'); expect(r.output).not.toContain('\ufffd');
  });
  it('fails malformed payloads closed', () => {
    expect(() => parseStandaloneSearch({ ...payload(), queries: [{ query: 'x', domains: ['https://example.com'] }] })).toThrow();
    expect(() => parseStandaloneSearch({ ...payload(), input: 'secret' })).toThrow();
  });
  it('admission is principal scoped, bounded, and reusable after release', () => {
    const a = new SearchAdmission(); const releases = [a.admit('a'), a.admit('a'), a.admit('b'), a.admit('b')];
    expect(a.admit('a')).toBeNull(); expect(a.admit('c')).toBeNull(); releases[0]!(); releases[0]!(); expect(a.admit('a')).toBeTypeOf('function');
  });
});
