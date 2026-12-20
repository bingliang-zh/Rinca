/** Development-only Vite entry for deterministic real Admin route captures. */
const fixtureUrl = new URL(window.location.href);
const route = fixtureUrl.searchParams.get('route') ?? '/usage';
const theme = fixtureUrl.searchParams.get('theme') === 'light' ? 'light' : 'dark';

localStorage.setItem('ai-proxy-hub.admin.appearance', theme);
localStorage.setItem('ai-proxy-hub.admin.api-key-names-visible', 'true');
window.history.replaceState({}, '', `/admin${route.startsWith('/') ? route : `/${route}`}`);

const totals = {
  inputTokens: 1200,
  outputTokens: 640,
  cacheReadTokens: 240,
  cacheWriteTokens: 0,
  costUsd: 0.018,
  requests: 2,
  totalRequests: 2,
  successRate: 0.5,
};
const usageRow = {
  apiKeyId: 'css-fixture-key',
  publicPath: '/api/self-host/v1/chat/completions',
  upstreamPath: '/v1/chat/completions',
  endpoint: '/api/self-host/v1/chat/completions',
  reasoningEffort: null,
  inputTokens: 800,
  outputTokens: 400,
  cacheReadTokens: 120,
  cacheWriteTokens: 0,
  costUsd: 0.012,
  durationMs: 1250,
  duration: 1.25,
  ttft: 0.2,
  decode: 1.05,
  decodeTps: 24,
  metricsAvailable: true,
  requestId: 'usage-fixture-1',
  timestamp: 1_700_000_000_000,
  model: 'gpt-5.5',
  provider: 'openai',
  status: 200,
  stream: true,
  error: null,
};
const apiKey = {
  id: 'css-fixture-key',
  name: 'Pixel Fixture Key',
  keyPrefix: 'hub-',
  createdAt: Date.UTC(2026, 10, 16, 10, 0),
  lastUsedAt: Date.UTC(2026, 10, 16, 9, 0),
  enabled: true,
  providers: { 'self-host': true },
  extraProviders: { comfyui: true },
  capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': true },
};
const keyStat = { ...apiKey, costUsd: 0.018, models: [{ model: 'gpt-5.5', inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0, costUsd: 0.018, requests: 2, pricing: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } }] };
const dashboardStats = { models: [keyStat], grandTotal: totals, keys: [keyStat], pricingTable: {} };
const dashboardProvider = {
  id: 'self-host', name: 'Self-Host', configured: true, available: true,
  lastCheckedAt: '2026-11-16T00:00:00.000Z', catalogModelCount: 1,
  models: [{ id: 'gpt-5.5', supportedEndpoints: ['/v1/chat/completions'] }],
};
const dashboardServices = {
  azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] },
  azureSpeech: { region: 'eastus', configured: false, hasKey: false },
  comfyui: { baseUrl: '', configured: false },
  comfyuiOps: { baseUrl: '', hasToken: false, configured: false },
};
const dashboardPreflight = {
  runId: null, phase: 'idle', profiles: {}, resultStatus: null, startedAt: null,
  updatedAt: '2026-11-16T00:00:00.000Z', completedAt: null, error: null, revision: 1, nodes: [], report: null,
};
const apiResponses: Record<string, unknown> = {
  '/health': { accessMode: 'normal' },
  '/admin/api/keys': [apiKey],
  '/admin/api/stats': dashboardStats,
  '/admin/api/providers': [dashboardProvider],
  '/admin/api/services': dashboardServices,
  '/admin/api/preflight': dashboardPreflight,
  '/admin/api/stats/models': { models: ['gpt-5.5'], providerModels: [{ provider: 'openai', model: 'gpt-5.5' }] },
  '/admin/api/stats/daily': {
    days: 30,
    summary: totals,
    series: [],
    byKey: null,
    byModel: [{ model: 'gpt-5.5', provider: 'openai', ...totals }],
    model: null,
    keyId: null,
  },
  '/admin/api/stats/perf': {
    days: 30,
    fromMs: 0,
    toMs: 1_700_000_000_000,
    dates: [],
    rows: [],
    models: ['gpt-5.5'],
    points: [{ ts: usageRow.timestamp, model: usageRow.model, ttft: 0.2, prefill: 600, decode: 24, e2e: 1.25 }],
    sampled: false,
    total: 1,
  },
  '/admin/api/stats/recent': { rows: [usageRow], total: 1 },
};
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const requestUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : input.href;
  const url = new URL(requestUrl, window.location.href);
  if (!url.pathname.startsWith('/admin/api/') && url.pathname !== '/health') return nativeFetch(input, init);
  const value = apiResponses[url.pathname];
  return value === undefined
    ? Response.json({ error: `No CSS fixture response for ${url.pathname}` }, { status: 404 })
    : Response.json(value);
};

void import('./main');
