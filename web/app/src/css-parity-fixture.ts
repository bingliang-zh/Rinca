import { historyCacheScope } from './historyCacheScope';

/** Development-only Vite entry for deterministic real-route CSS captures. */
const fixtureUrl = new URL(window.location.href);
const route = fixtureUrl.searchParams.get('route') ?? '/changelog';
const theme = fixtureUrl.searchParams.get('theme') === 'light' ? 'light' : 'dark';
const accent = fixtureUrl.searchParams.get('accent') ?? 'pink';
const scenario = fixtureUrl.searchParams.get('scenario') ?? '';
const fixtureToken = 'css-parity-fixture';

localStorage.setItem('ai-proxy-hub.api_key', fixtureToken);
localStorage.setItem('ai-proxy-hub.app.lang', 'en');
localStorage.setItem('ai-proxy-hub.app.appearance', theme);
localStorage.setItem('ai-proxy-hub.app.accent', accent);
if (scenario === 'chat-history') {
  localStorage.setItem('ai-proxy-hub.chat.display-markdown', fixtureUrl.searchParams.get('display') === 'markdown' ? 'true' : 'false');
  localStorage.setItem(`ai-proxy-hub.chat.history.${historyCacheScope(fixtureToken)}`, JSON.stringify([{
    id: 'css-parity-chat', title: 'CSS parity conversation', model: 'fixture-chat', mode: 'custom',
    reasoningEffort: 'off', turns: [
      { role: 'user', content: 'Summarize the release notes.' },
      { role: 'assistant', content: 'The **release is ready**.\n\n- Styles are feature-owned.\n- Existing controls remain interactive.' },
    ], createdAt: Date.UTC(2026, 10, 16, 10, 0), updatedAt: Date.UTC(2026, 10, 16, 10, 5),
  }]));
}
window.history.replaceState({}, '', `/app${route.startsWith('/') ? route : `/${route}`}`);

const agentState = {
  id: 'css-parity-session', title: 'CSS parity task', status: 'running', updatedAt: Date.UTC(2026, 10, 16, 10, 0),
  queue: [], compact: 'idle', autoRename: { enabled: false, turns: 0, checking: false },
  selection: { modelKey: 'fixture-chat', thinkingLevel: 'low' }, needsRecovery: false, interrupted: false,
  budget: { usedTokens: 640, elapsedMs: 12500 },
};
const agentDetail = {
  state: agentState, workspace: '/workspace/fixture', revision: 1,
  messages: [
    { id: 'css-parity-user', role: 'user', text: 'Inspect the release checklist.' },
    { id: 'css-parity-assistant', role: 'assistant', text: 'The checklist is ready. No blockers remain.' },
  ],
  context: { tokens: 640, contextWindow: 8192, percent: 8, estimated: false, autoCompactThresholdTokens: 7168 },
};

const apiResponses: Record<string, unknown> = {
  '/health': { accessMode: 'normal' },
  '/api/image/config': { image: { models: ['fixture-image'], defaultModel: 'fixture-image' } },
  '/api/tts/config': { tts: { models: ['fixture-voice'], defaultModel: 'fixture-voice' } },
  '/api/comfyui/config': { comfyui: { enabled: true, capabilities: { pluginsManage: true, modelsManage: true } } },
  '/api/v1/models': {
    object: 'list',
    data: [{ id: 'fixture-chat', provider: 'fixture', supported_endpoints: [
      { path: '/chat/completions', protocol: 'openai-chat-completions' },
    ], supported_reasoning_levels: ['off', 'low'] }],
  },
  '/api/pricing': {
    currency: 'USD', tokenUnit: '1M tokens',
    llm: [{ model: 'fixture-chat', input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 }],
    image: { models: ['fixture-image'], prices: {} }, comfyui: { available: false, model: 'comfyui' },
  },
  '/api/chat/history': { entries: [{
    id: 'css-parity-chat', title: 'CSS parity conversation', model: 'fixture-chat', mode: 'custom',
    reasoningEffort: 'off', turns: [
      { role: 'user', content: 'Summarize the release notes.' },
      { role: 'assistant', content: 'The **release is ready**.\n\n- Styles are feature-owned.\n- Existing controls remain interactive.' },
    ], createdAt: Date.UTC(2026, 10, 16, 10, 0), updatedAt: Date.UTC(2026, 10, 16, 10, 5),
  }] },
  '/api/tts/history': { entries: [] },
  '/api/agent/models': { default_mode_enabled: false, data: [] },
  '/__mock/gateway/settings': {
    compaction: { enabled: true, thresholdTokens: 262144, keepRecentTokens: 20000 },
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
    steeringMode: 'all', followUpMode: 'one-at-a-time', images: { autoResize: true, blockImages: false },
  },
  '/api/usage/daily': {
    days: 7,
    summary: { inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0, costUsd: 0.018, requests: 2, totalRequests: 2, successRate: 0.5 },
    byModel: [{ model: 'fixture-chat', provider: 'fixture', inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0, costUsd: 0.018, requests: 2 }],
    series: [{ date: '2026-11-15', inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0, costUsd: 0.018, requests: 2 }],
    byModelDaily: [{ date: '2026-11-15', model: 'fixture-chat', provider: 'fixture', inputTokens: 1200, outputTokens: 640, cacheReadTokens: 240, cacheWriteTokens: 0, costUsd: 0.018, requests: 2 }],
  },
  '/api/usage/models': { providerModels: [{ provider: 'fixture', model: 'fixture-chat' }] },
  '/api/usage/perf': {
    days: 7, dates: [], rows: [], models: ['fixture-chat'], fromMs: 1794787200000, toMs: 1794873600000,
    points: [{ ts: 1794823200000, model: 'fixture-chat', ttft: 0.2, prefill: 600, decode: 24, e2e: 1.25 }], sampled: false, total: 1,
  },
  '/api/usage/recent': {
    total: 1,
    rows: [{ requestId: 'css-parity-request', timestamp: 1794823200000, apiKeyId: 'fixture-key', model: 'fixture-chat', provider: 'fixture', publicPath: '/api/v1/chat/completions', upstreamPath: '/v1/chat/completions', endpoint: '/api/v1/chat/completions', reasoningEffort: null, inputTokens: 800, outputTokens: 400, cacheReadTokens: 120, cacheWriteTokens: 0, costUsd: 0.012, status: 200, stream: true, error: null, duration: 1.25, ttft: 0.2, prefillTps: 600, decode: 1.05, decodeTps: 24, metricsAvailable: true }],
  },
};
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const requestUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : input.href;
  const url = new URL(requestUrl, window.location.href);
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
  if (url.pathname === '/api/image/history') {
    const entries = scenario === 'image-history' ? [{
      id: 'css-parity-image', prompt: 'A quiet mountain lake at dawn',
      params: { size: '1024x1024', quality: 'auto', output_format: 'png', n: 1 },
      imageCount: 1, format: 'png', createdAt: Date.UTC(2026, 10, 16, 10, 0),
    }] : [];
    return Response.json({ entries });
  }
  if (/^\/api\/image\/history\/css-parity-image\/images\/0(?:\/thumbnail)?$/.test(url.pathname)) {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqP8AAAAASUVORK5CYII='), char => char.charCodeAt(0));
    return new Response(new Blob([png], { type: 'image/png' }), { headers: { 'Content-Type': 'image/png' } });
  }
  if (url.pathname === '/__mock/gateway/sessions') {
    return Response.json({ sessions: scenario === 'agent-session' ? [agentState] : [] });
  }
  if (url.pathname.startsWith('/__mock/gateway/sessions/css-parity-session')) {
    if (url.pathname.endsWith('/events')) {
      const stream = new ReadableStream({ start() { /* Keep the real-time watch open without emitting changes. */ } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (url.pathname.endsWith('/commands')) return Response.json({ commands: [] });
    return Response.json(agentDetail);
  }
  const value = apiResponses[url.pathname];
  return value === undefined
    ? Response.json({ error: `No CSS fixture response for ${url.pathname}` }, { status: 404 })
    : Response.json(value);
};

void import('./main');
