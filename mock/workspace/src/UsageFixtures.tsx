import { useLayoutEffect, useRef, type ReactNode } from 'react';

const totals = {
  inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0,
  costUsd: 0.018, requests: 2, totalRequests: 2, successRate: 0.5,
};
const row = {
  apiKeyId: 'fixture-key', publicPath: '/api/self-host/v1/chat/completions',
  upstreamPath: '/v1/chat/completions', endpoint: '/api/self-host/v1/chat/completions',
  reasoningEffort: null, inputTokens: 800, outputTokens: 400, cacheReadTokens: 120,
  cacheWriteTokens: 0, costUsd: 0.012, durationMs: 1250, duration: 1.25,
  ttft: 0.2, decode: 1.05, decodeTps: 24, metricsAvailable: true,
  requestId: 'usage-fixture-1', timestamp: 1_700_000_000_000, model: 'gpt-5.5',
  provider: 'openai', status: 200, stream: true, error: null,
};
const daily = {
  days: 7, summary: totals, byModel: [{ model: 'gpt-5.5', provider: 'openai', ...totals }],
  series: [], byModelDaily: [], byKey: null,
};
const perf = {
  days: 7, fromMs: 0, toMs: 1_700_000_000_000, dates: [], rows: [],
  models: ['gpt-5.5'], points: [{ ts: row.timestamp, model: row.model, ttft: 0.2, prefill: 600, decode: 24, e2e: 1.25 }],
  sampled: false, total: 1,
};

const originalFetch = window.fetch;

/* A story may override the scatter points (e.g. burst-flagged decode
   samples) while keeping every other fixture endpoint deterministic. */
let perfOverride: unknown = null;
const fixtureFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  // Inline data/blob URLs belong to the browser, not the mocked Hub API.
  if (url.startsWith('data:') || url.startsWith('blob:')) return originalFetch.call(window, input, init);
  let body: unknown;
  if (url.includes('/admin/api/keys')) body = [{ id: 'fixture-key', name: 'Pixel fixture key' }];
  else if (url.includes('/daily')) body = daily;
  else if (url.includes('/models')) body = { models: ['gpt-5.5'], providerModels: [{ provider: 'openai', model: 'gpt-5.5' }] };
  else if (url.includes('/perf')) body = perfOverride ?? perf;
  else if (url.includes('/recent')) body = { rows: [row], total: 1, limit: 20, offset: 0, days: 7 };
  else throw new Error(`Unexpected Usage fixture request: ${url}`);
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

/** Install deterministic endpoints before the page's data effects and restore on story unmount. */
export function UsageFetchFixtures({ children, perfPoints }: { children: ReactNode; perfPoints?: unknown[] }) {
  const original = useRef(window.fetch);
  useLayoutEffect(() => {
    window.fetch = fixtureFetch;
    perfOverride = perfPoints
      ? { ...perf, points: perfPoints, total: perfPoints.length, sampled: false }
      : null;
    return () => { window.fetch = original.current; perfOverride = null; };
  }, [perfPoints]);
  return children;
}
