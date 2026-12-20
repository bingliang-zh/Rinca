import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gemini-catalog-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.resetModules();
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function nativeRow(name: string, methods: string[]) {
  return { name: `models/${name}`, displayName: name, inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: methods };
}

async function saveGeminiKey() {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ geminiApiKey: 'gemini-test-key', geminiBaseUrl: 'https://gen.test/v1beta/openai' });
}

it('keeps only generateContent chat models using the native metadata list', async () => {
  await saveGeminiKey();
  const native = {
    models: [
      nativeRow('gemini-3.6-flash', ['generateContent', 'countTokens', 'createCachedContent', 'batchGenerateContent']),
      nativeRow('gemma-4-31b-it', ['generateContent', 'countTokens']),
      nativeRow('gemini-3.8-flash-tts', ['generateContent', 'countTokens', 'batchGenerateContent']),
      nativeRow('gemini-3.1-flash-image', ['generateContent', 'countTokens', 'batchGenerateContent']),
      nativeRow('nano-banana-pro-preview', ['generateContent', 'countTokens']),
      nativeRow('lyria-4', ['generateContent', 'countTokens']),
      nativeRow('gemini-transcribe-1', ['generateContent', 'countTokens']),
      nativeRow('gemini-embedding-2', ['embedContent', 'countTextTokens', 'countTokens']),
      nativeRow('gemini-4-live', ['bidiGenerateContent']),
      nativeRow('aqa', ['generateAnswer']),
      nativeRow('gemini-decision-1', ['createDecision']),
      nativeRow('gemini-2.5-computer-use-preview-10-2025', ['generateContent', 'countTokens']),
      nativeRow('gemini-mystery-chat', ['generateContent']),
    ],
  };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://gen.test/v1beta/models') && url.includes(':countTokens')) {
      // Retire one candidate the way Google does for plan-blocked ids.
      if (url.includes('gemma-4-31b-it')) return new Response('gone', { status: 404 });
      return new Response(JSON.stringify({ totalTokens: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://gen.test/v1beta/models')) {
      return new Response(JSON.stringify(native), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected upstream ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const { getProviderCatalog } = await import('../src/providerCatalog');
  const catalog = await getProviderCatalog('gemini', { force: true });
  expect(catalog.available).toBe(true);
  // The 404'd candidate is dropped as unavailable to this plan/key; the
  // probed-ok one survives with native metadata attached; a chat model that
  // never advertises countTokens is kept unverified (a 404 there would be
  // ambiguous, not a plan signal).
  expect(catalog.models.map(model => model.id)).toEqual([
    'models/gemini-3.6-flash', 'models/gemini-mystery-chat',
  ]);
  expect(fetcher.mock.calls.some(([u]) => String(u).includes('gemini-mystery-chat:countTokens'))).toBe(false);
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('https://gen.test/v1beta/models?pageSize=200'),
    expect.objectContaining({ headers: expect.objectContaining({ 'x-goog-api-key': 'gemini-test-key' }) }));
  expect(fetcher).toHaveBeenCalledWith('https://gen.test/v1beta/models/gemini-3.6-flash:countTokens',
    expect.objectContaining({ method: 'POST' }));
  expect(catalog.models[0]).toEqual(expect.objectContaining({
    context_length: 1048576, limits: { max_output_tokens: 65536 }, display_name: 'gemini-3.6-flash',
    capabilities: { supports: { input_images: true } }, input_modalities: ['text', 'image'],
  }));
  // The probe never generates: only catalog reads and countTokens go out.
  expect(fetcher.mock.calls.every(([u, init]) => u.includes(':countTokens')
    || u.includes('/models') || (init as RequestInit | undefined)?.method === undefined)).toBe(true);
});

it('pages the native list and filters by name when the OpenAI-compatible list is used as fallback', async () => {
  await saveGeminiKey();
  const fetcher = vi.fn(async (url: string) => {
    if (url.startsWith('https://gen.test/v1beta/models')) {
      return new Response(JSON.stringify({ models: [nativeRow('gemini-3.6-flash', ['generateContent'])] }), { status: 500 });
    }
    if (url.startsWith('https://gen.test/v1beta/openai/models')) {
      return new Response(JSON.stringify({ object: 'list', data: [
        { id: 'models/gemini-3.6-flash', object: 'model', owned_by: 'google' },
        { id: 'models/gemini-3.8-flash-tts', object: 'model', owned_by: 'google' },
        { id: 'models/gemini-embedding-2', object: 'model', owned_by: 'google' },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected upstream ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const { getProviderCatalog } = await import('../src/providerCatalog');
  const catalog = await getProviderCatalog('gemini', { force: true });
  expect(catalog.available).toBe(true);
  expect(catalog.models.map(model => model.id)).toEqual(['models/gemini-3.6-flash']);
  expect(fetcher).toHaveBeenCalledWith('https://gen.test/v1beta/openai/models',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer gemini-test-key' }) }));
});

it('keeps every candidate when the plan probe errors, so outages never empty the catalog', async () => {
  await saveGeminiKey();
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes(':countTokens')) return new Response('boom', { status: 503 });
    if (url.startsWith('https://gen.test/v1beta/models')) {
      return new Response(JSON.stringify({ models: [nativeRow('gemini-3.6-flash', ['generateContent'])] }), { status: 200 });
    }
    throw new Error(`unexpected upstream ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const { getProviderCatalog } = await import('../src/providerCatalog');
  const catalog = await getProviderCatalog('gemini', { force: true });
  expect(catalog.available).toBe(true);
  expect(catalog.models.map(model => model.id)).toEqual(['models/gemini-3.6-flash']);
});

it('caches plan verdicts across refreshes and only probes ids it has not seen', async () => {
  await saveGeminiKey();
  const models = [nativeRow('gemini-3.6-flash', ['generateContent', 'countTokens'])];
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes(':countTokens')) return new Response(JSON.stringify({ totalTokens: 1 }), { status: 200 });
    if (url.startsWith('https://gen.test/v1beta/models')) {
      return new Response(JSON.stringify({ models }), { status: 200 });
    }
    throw new Error(`unexpected upstream ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const { getProviderCatalog, clearProviderCatalogCache } = await import('../src/providerCatalog');
  await getProviderCatalog('gemini', { force: true });
  expect(fetcher.mock.calls.filter(([u]) => String(u).includes(':countTokens'))).toHaveLength(1);
  await getProviderCatalog('gemini', { force: true });
  expect(fetcher.mock.calls.filter(([u]) => String(u).includes(':countTokens'))).toHaveLength(1);
  // A new Gemini release still gets probed on the next refresh.
  models.push(nativeRow('gemini-3.9-flash', ['generateContent', 'countTokens']));
  const callsBefore = fetcher.mock.calls.length;
  await getProviderCatalog('gemini', { force: true });
  expect(fetcher.mock.calls.slice(callsBefore)
    .filter(([u]) => String(u).includes(':countTokens')).map(([u]) => u))
    .toEqual(['https://gen.test/v1beta/models/gemini-3.9-flash:countTokens']);
  const probesBefore = fetcher.mock.calls.filter(([u]) => String(u).includes(':countTokens')).length;
  // Rotating settings (admin Apply path) clears the verdicts and re-probes.
  clearProviderCatalogCache('gemini');
  await getProviderCatalog('gemini', { force: true });
  expect(fetcher.mock.calls.filter(([u]) => String(u).includes(':countTokens'))).toHaveLength(probesBefore + 2);
});

it('fails closed when both Gemini catalog surfaces are unreachable', async () => {
  await saveGeminiKey();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 503 })));
  const { getProviderCatalog } = await import('../src/providerCatalog');
  const catalog = await getProviderCatalog('gemini', { force: true });
  expect(catalog.available).toBe(false);
  expect(catalog.models).toEqual([]);
});
