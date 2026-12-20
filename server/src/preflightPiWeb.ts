/**
 * Pi web-agent preflight branch (spec 42 "Pi web-agent branch").
 *
 * Pi is an agent execution layer rather than an LLM provider, so this branch
 * lives in `Extra services`. It pings the bridge's lightweight `GET /health`,
 * checks readiness, verifies the effective tool allowlist and Hub policy
 * digest reported by the bridge, then
 * proves model availability and runs one real `web_search` tool-call smoke
 * through the bridge. The smoke requires evidence of a real tool lifecycle
 * (start, completion, at least one safe HTTP(S) source, model continuation,
 * and an aggregate snake_case usage record) rather than model-authored text
 * claiming it searched. Query and result bodies are never written to reasons;
 * only counts and safe source hostnames are surfaced.
 */

import { randomUUID } from 'node:crypto';
import {
  agentCapabilityForModel,
  agentConfigValid,
  isHubSelfHostRelayEndpoint,
  loadAgentConfig,
  resolveEndpointForModel,
} from './agent';
import type { PreflightCheck, PreflightNode, PreflightStatus } from './preflight';
import { check, failedCheck, skippedCheck } from './preflight';
import {
  modelSupportsImagesForEndpoint,
  type ProviderCatalogState,
  type ProviderModel,
  type ModelEndpointPath,
} from './providerCatalog';
import { getActiveProviders, PROVIDER_PRIORITY, type Provider } from './providers';
import { isSafePublicSourceUrl } from './sourceUrl';

/** The only tool the Hub-owned policy exposes to the agent (spec 22). */
export const PI_AGENT_EXPECTED_TOOL_ALLOWLIST: readonly string[] = ['web_search'];

/**
 * Exact sha256 digest of the pinned Hub search policy, computed by the bridge
 * (`computePolicyDigest()`). Compared for equality -- a mere 64-hex regex could
 * never tell a genuine policy from a replaced one (review item #6).
 */
export const PI_AGENT_EXPECTED_POLICY_DIGEST = '30067bdd2e512753786ab91f6d7a7b794a3090e18b51fd0db2126d395d4436a4';

/** Bounded smoke deadline; deliberately avoids the twenty-minute near-limit timeout. */
export const PI_AGENT_PREFLIGHT_SMOKE_TIMEOUT_MS = 90_000;
export const PI_AGENT_PREFLIGHT_HEALTH_TIMEOUT_MS = 5_000;
/** Preferred subscription model when several hosted Codex rows are available. */
export const PI_AGENT_PREFLIGHT_CODEX_MODEL = 'gpt-5.6-luna';
/** Deliberately tiny prompt: one fixed search and one short continuation. */
export const PI_AGENT_PREFLIGHT_SMOKE_INPUT =
  'Use web_search exactly once to find the official OpenAI website URL, then answer in one short sentence.';

export type PiPreflightProvider = Provider;

/**
 * Representative hosted provider for the single smoke: every provider in the
 * system's canonical routing order (the same order chat routes in), minus
 * self-host which is selected separately. There is deliberately no
 * hand-picked fallback allowlist: which provider actually works is decided by
 * the live configured/available catalog state inside the selection loop, so a
 * new provider or a changed instance (only DeepSeek live, Codex auth expired,
 * …) needs no change here.
 */
const HOSTED_PREFLIGHT_PROVIDERS: readonly Provider[] = PROVIDER_PRIORITY.filter(provider => provider !== 'self-host');

export interface PiWebAgentTarget {
  provider: PiPreflightProvider;
  model: ProviderModel;
  endpoint: {
    baseUrl: string;
    apiKey: string;
    endpointId: string;
    supportsImages: boolean;
    apiEndpoint: ModelEndpointPath;
  };
}

const GROUP = 'Extra services' as const;

export interface PiWebAgentNode extends PreflightNode {}

const ID = {
  health: 'service.pi-agent.health',
  registration: 'service.pi-agent.registration',
  sdk: 'service.pi-agent.sdk',
  smoke: 'service.pi-agent.smoke',
} as const;

const NODES: Record<keyof typeof ID, PiWebAgentNode> = {
  health: { id: ID.health, group: GROUP, label: 'Pi web agent · Health' },
  registration: { id: ID.registration, group: GROUP, label: 'Pi web agent · pi-web-access and policy registration', parentId: ID.health },
  sdk: { id: ID.sdk, group: GROUP, label: 'Pi web agent · SDK initialization and model availability', parentId: ID.registration },
  smoke: { id: ID.smoke, group: GROUP, label: 'Pi web agent · web_search tool-call smoke', parentId: ID.sdk },
};

export interface PiWebAgentPreflightOptions {
  /** Provider catalog states already fetched by the surrounding preflight run. */
  states: ProviderCatalogState[];
  /** Hub URL/key used only for the private Codex fallback endpoint. */
  hubBaseUrl?: string;
  hubApiKey?: string;
  /** Injectable transport for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  onStart?: (node: PiWebAgentNode) => void;
  onResult?: (check: PreflightCheck) => void;
}

/** Structural subset of decoded SSE `data:` payloads the smoke understands. */
interface SsePayload {
  type?: string;
  query_count?: number;
  result_count?: number;
  sources?: Array<{ id?: unknown; title?: unknown; url?: unknown }>;
  text?: string;
  delta?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  model_calls?: number;
  search_calls?: number;
  code?: string;
  stop_reason?: string;
}

interface SmokeObservation {
  searchStarted: boolean;
  queryCount: number;
  searchCompleted: boolean;
  safeSources: Array<{ hostname: string; url: string }>;
  modelRounds: number;
  sawTextDelta: boolean;
  terminal: 'completed' | 'failed' | 'none';
  failureCode: string | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    modelCalls: number | null;
    searchCalls: number | null;
  };
}

function makeObservation(): SmokeObservation {
  return {
    searchStarted: false,
    queryCount: 0,
    searchCompleted: false,
    safeSources: [],
    modelRounds: 0,
    sawTextDelta: false,
    terminal: 'none',
    failureCode: null,
    usage: {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      modelCalls: null,
      searchCalls: null,
    },
  };
}

/** Hub-side defense in depth: only safe public HTTP(S) source URLs are evidence. */
export const isSafePreflightSourceUrl = isSafePublicSourceUrl;

function parseDataLine(line: string): SsePayload | null {
  if (!line.startsWith('data: ')) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(line.slice(6));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  return payload as SsePayload;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  onPayload: (payload: SsePayload) => void,
): Promise<void> {
  let buffer = '';
  const lines: string[] = [];
  const push = (text: string): void => {
    buffer += text;
    while (true) {
      const index = buffer.indexOf('\n');
      if (index === -1) break;
      lines.push(buffer.slice(0, index).replace(/\r$/, ''));
      buffer = buffer.slice(index + 1);
    }
  };
  for await (const chunk of body) {
    push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    let line = lines.shift();
    while (line !== undefined) {
      const payload = parseDataLine(line);
      if (payload) onPayload(payload);
      line = lines.shift();
    }
  }
  if (buffer.length > 0) {
    const payload = parseDataLine(buffer.replace(/\r$/, ''));
    if (payload) onPayload(payload);
  }
}

function applyPayload(obs: SmokeObservation, payload: SsePayload): void {
  switch (payload.type) {
    case 'web_search.started':
      obs.searchStarted = true;
      obs.queryCount = Math.max(obs.queryCount, typeof payload.query_count === 'number' ? payload.query_count : 1);
      break;
    case 'web_search.completed': {
      obs.searchCompleted = true;
      const seen = new Set(obs.safeSources.map((source) => source.url));
      for (const source of payload.sources ?? []) {
        if (typeof source?.url !== 'string' || !isSafePreflightSourceUrl(source.url)) continue;
        if (seen.has(source.url)) continue;
        seen.add(source.url);
        const hostname = String(new URL(source.url).hostname);
        obs.safeSources.push({ hostname, url: source.url });
      }
      break;
    }
    case 'output_text.delta':
      if (typeof payload.text === 'string' && payload.text.length > 0) obs.sawTextDelta = true;
      break;
    case 'usage': {
      obs.usage.inputTokens = typeof payload.input_tokens === 'number' ? payload.input_tokens : null;
      obs.usage.outputTokens = typeof payload.output_tokens === 'number' ? payload.output_tokens : null;
      obs.usage.cacheReadTokens = typeof payload.cache_read_tokens === 'number' ? payload.cache_read_tokens : null;
      obs.usage.cacheWriteTokens = typeof payload.cache_write_tokens === 'number' ? payload.cache_write_tokens : null;
      obs.usage.modelCalls = typeof payload.model_calls === 'number' ? payload.model_calls : null;
      obs.usage.searchCalls = typeof payload.search_calls === 'number' ? payload.search_calls : null;
      break;
    }
    case 'response.completed':
      obs.terminal = 'completed';
      break;
    case 'response.failed':
      obs.terminal = 'failed';
      obs.failureCode = typeof payload.code === 'string' ? payload.code : 'agent_runtime_unavailable';
      break;
    default:
      break;
  }
}

/** Run the Pi web-agent preflight branch. Records begin/check progress events. */
export async function runPiWebAgentChecks(options: PiWebAgentPreflightOptions): Promise<void> {
  const onStart = options.onStart ?? ((): void => {});
  const onResult = options.onResult ?? ((): void => {});
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const config = loadAgentConfig();

  // Agent mode is a required Hub capability. Invalid static configuration is
  // therefore an error (not an optional-feature warning), and descendants are
  // skipped because there is no safe bridge endpoint to probe.
  if (!agentConfigValid(config)) {
    const startedAt = now();
    onStart(NODES.health);
    onResult(failedCheck(
      ID.health,
      GROUP,
      NODES.health.label,
      new Error('Pi web agent capability is not configured: a valid internal bridge URL and token are required.'),
      startedAt,
    ));
    const skipReason = 'Skipped because the required Pi web agent capability is not configured.';
    for (const node of [NODES.registration, NODES.sdk, NODES.smoke]) {
      onStart(node);
      onResult(skippedCheck(node.id, node.group, node.label, skipReason, node.parentId));
    }
    return;
  }

  // 1) Health: lightweight bridge ping; no model or search work.
  const healthStartedAt = now();
  onStart(NODES.health);
  let healthPayload: Record<string, unknown> | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PI_AGENT_PREFLIGHT_HEALTH_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(`${config.baseUrl}/health`, { signal: controller.signal });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && body && typeof body === 'object') healthPayload = body as Record<string, unknown>;
  } catch {
    healthPayload = null;
  } finally {
    // Clear the 5s abort timer as soon as the health ping settles.
    clearTimeout(timer);
  }
  const sdkProbe = healthPayload?.sdk_probe as { ok?: unknown } | undefined;
  const healthOk = Boolean(
    healthPayload &&
    healthPayload.ok === true &&
    healthPayload.ready === true,
  );
  onResult(healthOk
    ? check(ID.health, GROUP, NODES.health.label, 'pass', 'Pi bridge health endpoint reported ready.', healthStartedAt)
    : failedCheck(ID.health, GROUP, NODES.health.label, new Error('Pi bridge health check failed; is pi-agent reachable?'), healthStartedAt));
  if (!healthOk) {
    const reason = 'Skipped because the Pi bridge Health check did not pass.';
    for (const node of [NODES.registration, NODES.sdk, NODES.smoke]) {
      onStart(node);
      onResult(skippedCheck(node.id, node.group, node.label, reason, node.parentId));
    }
    return;
  }

  // 2) pi-web-access and policy registration: effective tool allowlist + digest.
  const registrationStartedAt = now();
  onStart(NODES.registration);
  const allowlist = Array.isArray(healthPayload!.tool_allowlist)
    ? (healthPayload!.tool_allowlist as unknown[]).map(String)
    : null;
  const allowlistOk = Boolean(
    allowlist &&
    allowlist.length === PI_AGENT_EXPECTED_TOOL_ALLOWLIST.length &&
    allowlist.every((tool) => PI_AGENT_EXPECTED_TOOL_ALLOWLIST.includes(tool)),
  );
  const probeTools =
    healthPayload && typeof healthPayload.sdk_probe === 'object' && healthPayload.sdk_probe !== null
      ? (healthPayload.sdk_probe as { tools?: unknown }).tools
      : null;
  const probeToolsOk = Boolean(
    Array.isArray(probeTools) &&
    probeTools.length === PI_AGENT_EXPECTED_TOOL_ALLOWLIST.length &&
    (probeTools as unknown[]).every((tool) => PI_AGENT_EXPECTED_TOOL_ALLOWLIST.includes(String(tool))),
  );
  const digest = String(healthPayload!.policy_digest ?? '');
  // Equality against the pinned digest, not a shape-only hex regex.
  const digestOk = digest === PI_AGENT_EXPECTED_POLICY_DIGEST;
  const registrationFailures: string[] = [];
  if (!allowlistOk) registrationFailures.push(`tool allowlist is ${JSON.stringify(allowlist ?? [])} (expected ${JSON.stringify(PI_AGENT_EXPECTED_TOOL_ALLOWLIST)})`);
  if (!probeToolsOk) registrationFailures.push(`SDK probe tools are ${JSON.stringify(probeTools ?? [])} (expected ${JSON.stringify(PI_AGENT_EXPECTED_TOOL_ALLOWLIST)})`);
  if (!digestOk) registrationFailures.push(`Hub policy digest mismatch (got ${digest.slice(0, 12)}…, expected ${PI_AGENT_EXPECTED_POLICY_DIGEST.slice(0, 12)}…)`);
  onResult(registrationFailures.length === 0
    ? check(ID.registration, GROUP, NODES.registration.label, 'pass', `Tool allowlist is web_search only; SDK probe tools match; Hub policy digest ${digest.slice(0, 12)}… verified by equality.`, registrationStartedAt)
    : failedCheck(ID.registration, GROUP, NODES.registration.label, new Error(`Registration mismatch: ${registrationFailures.join('; ')}`), registrationStartedAt));
  if (registrationFailures.length > 0) {
    const reason = 'Skipped because the policy registration check did not pass.';
    for (const node of [NODES.sdk, NODES.smoke]) {
      onStart(node);
      onResult(skippedCheck(node.id, node.group, node.label, reason, node.parentId));
    }
    return;
  }

  // 3) SDK initialization and model availability: pick the first eligible
  //    self-host model in catalog order, or the first eligible hosted-provider
  //    model when no self-host model is available. Then PROVE
  //    that exact model constructs and disposes a real AgentSession on the
  //    bridge (review round 3, finding #4: the placeholder startup probe alone
  //    can never prove the selected eligible model initializes). No tokens are
  //    spent: the per-model /probe-session probe never prompts the model.
  const sdkStartedAt = now();
  onStart(NODES.sdk);
  const chosen = selectPreflightAgentTarget(options.states, {
    hubBaseUrl: options.hubBaseUrl,
    hubApiKey: options.hubApiKey,
  });
  const probeOk = sdkProbe?.ok === true;
  let sdkOk = false;
  let sdkFailure: string | null = null;
  if (!probeOk) {
    sdkFailure = 'The bridge reported its startup SDK probe as failed; the SDK/loader/AgentSession lifecycle did not initialize.';
  } else if (!chosen) {
    sdkFailure = 'No available Agent-compatible model was found in preflight order (self-host first, then hosted provider routes); cannot initialize the agent session.';
  } else {
    const perModel = await runPerModelSdkProbe({ config, model: chosen.model.id, endpoint: chosen.endpoint, fetchImpl, now });
    if (perModel.ok) {
      sdkOk = true;
    } else {
      sdkFailure = `Per-model SDK probe failed for ${chosen.model.id}: ${perModel.error ?? 'unknown reason'}`;
    }
  }
  const chosenDescription = chosen?.provider === 'self-host'
    ? `eligible self-host model ${chosen.model.id} resolved to endpoint ${chosen.endpoint.endpointId}`
    : chosen
      ? `eligible ${chosen.provider} model ${chosen.model.id} through the Hub provider route`
      : '';
  onResult(sdkOk
    ? check(ID.sdk, GROUP, NODES.sdk.label, 'pass', `Bridge SDK probe passed (pi-web-access + Hub policy loaded); ${chosenDescription} and constructed/disposed an AgentSession without prompting.`, sdkStartedAt)
    : failedCheck(ID.sdk, GROUP, NODES.sdk.label, new Error(sdkFailure ?? 'SDK/model availability check failed'), sdkStartedAt));
  if (!sdkOk) {
    onStart(NODES.smoke);
    onResult(skippedCheck(ID.smoke, GROUP, NODES.smoke.label, 'Skipped because SDK/model availability check did not pass.', NODES.smoke.parentId));
    return;
  }
  // sdkOk requires a selected model (set in the branch above); this guard
  // narrows `chosen` for TypeScript and is unreachable in practice.
  if (!chosen) return;

  // 4) web_search tool-call smoke through the real bridge.
  onStart(NODES.smoke);
  const smoke = await runWebSearchSmoke({ config, provider: chosen.provider, model: chosen.model.id, endpoint: chosen.endpoint, fetchImpl, now });
  onResult(smoke);
}

function preferredNativeEndpoint(model: ProviderModel): ModelEndpointPath | undefined {
  return model.supported_endpoints.find(endpoint => endpoint.path === '/chat/completions')?.path
    ?? model.supported_endpoints[0]?.path;
}

function selectSelfHostModel(
  states: ProviderCatalogState[],
  hubApiKey = '',
): PiWebAgentTarget | null {
  for (const state of states) {
    if (state.provider !== 'self-host' || !state.configured || !state.available) continue;
    for (const model of state.models) {
      if (!agentCapabilityForModel(model)) continue;
      const apiEndpoint = preferredNativeEndpoint(model);
      if (!apiEndpoint) continue;
      const endpoint = resolveEndpointForModel(model, hubApiKey, apiEndpoint);
      if (!endpoint) continue;
      return {
        provider: 'self-host',
        model,
        endpoint: {
          ...endpoint,
          apiEndpoint,
          supportsImages: modelSupportsImagesForEndpoint(model, apiEndpoint),
        },
      };
    }
  }
  return null;
}

function parseHubBaseUrl(value: string): string | null {
  const normalized = value.trim().replace(/\/+$/, '');
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return normalized;
  } catch {
    return null;
  }
}

function selectHostedModel(
  states: ProviderCatalogState[],
  options: { hubBaseUrl?: string; hubApiKey?: string },
): PiWebAgentTarget | null {
  const hubApiKey = options.hubApiKey?.trim() ?? '';
  const hubBaseUrl = parseHubBaseUrl(options.hubBaseUrl ?? '');
  if (!hubApiKey || !hubBaseUrl) return null;

  // Canonical routing order; configured() and the live catalog decide what
  // works, so the smoke exercises the provider that is actually standing by.
  const activeProviders = new Set(getActiveProviders());
  for (const provider of HOSTED_PREFLIGHT_PROVIDERS) {
    if (!activeProviders.has(provider)) continue;
    const state = states.find((item) => item.provider === provider);
    if (!state?.configured || !state.available) continue;
    const candidates = state.models.filter((item) => (
      item.provider === provider
      && agentCapabilityForModel(item)
      && preferredNativeEndpoint(item)
    ));
    const model = provider === 'openai-codex'
      ? candidates.find((item) => item.id === PI_AGENT_PREFLIGHT_CODEX_MODEL) ?? candidates[0]
      : candidates[0];
    if (!model) continue;
    const apiEndpoint = preferredNativeEndpoint(model)!;
    return {
      provider,
      model,
      endpoint: {
        baseUrl: `${hubBaseUrl}/api/${provider}/v1`,
        apiKey: hubApiKey,
        endpointId: `hub-${provider}`,
        apiEndpoint,
        supportsImages: modelSupportsImagesForEndpoint(model, apiEndpoint),
      },
    };
  }
  return null;
}

/** Select self-host first, then any eligible hosted provider route. */
export function selectPreflightAgentTarget(
  states: ProviderCatalogState[],
  options: { hubBaseUrl?: string; hubApiKey?: string } = {},
): PiWebAgentTarget | null {
  return selectSelfHostModel(states, options.hubApiKey?.trim() ?? '') ?? selectHostedModel(states, options);
}

/**
 * A selected self-host model resolves through the Hub's own `/api/self-host/v1`
 * relay when the endpoint is a paired device; that relay authenticates the
 * bearer the bridge receives (unlike a direct endpoint carrying its own device
 * token), so the preflight must mint a probe key for it exactly as for hosted
 * provider routes. Without one, the smoke's turn fails 401 on every instance
 * that is not trusted-LAN.
 */
function selfHostSelectionNeedsProbeKey(states: ProviderCatalogState[]): boolean {
  const selected = selectSelfHostModel(states);
  return selected?.provider === 'self-host' && isHubSelfHostRelayEndpoint(selected.endpoint);
}

/** Whether the surrounding preflight must mint a short-lived Hub probe key. */
export function piWebAgentNeedsHubProbeKey(states: ProviderCatalogState[]): boolean {
  // A self-host selection that resolves to a direct device endpoint carries its
  // own data token and wins without any Hub credential; only the paired relay
  // or a hosted fallback needs the probe key.
  if (selfHostSelectionNeedsProbeKey(states)) return true;
  if (selectSelfHostModel(states) !== null) return false;
  return states.some((state) => (
    state.provider !== 'self-host'
    && state.configured
    && state.available
    && state.models.some((model) => (
      model.provider === state.provider
      && agentCapabilityForModel(model)
      && preferredNativeEndpoint(model)
    ))
  ));
}

/**
 * Resolve the Hub base URL visible from the Pi sidecar. The normal in-process
 * preflight URL is loopback and is not reachable from the separate Compose
 * container, so use the stable Compose service name unless an operator gives
 * an explicit override for a non-Compose layout.
 */
export function resolvePiPreflightHubBaseUrl(
  hubBaseUrl: string,
): string {
  const normalized = hubBaseUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(normalized);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
      return 'http://ai-proxy-hub:4000';
    }
  } catch {
    // The target selector will fail closed on an invalid URL.
  }
  return normalized;
}

/**
 * Prove the SELECTED eligible self-host model can construct and dispose a real
 * AgentSession on the bridge, without paying for a prompt (review round 3,
 * finding #4). Calls the bridge's authenticated per-model /probe-session route
 * with the exact endpoint the smoke is about to use. Bounded like the health
 * ping: session construction is synchronous and never prompts the model.
 */
async function runPerModelSdkProbe(options: {
  config: { baseUrl: string; internalToken: string };
  model: string;
  endpoint: {
    baseUrl: string;
    apiKey: string;
    endpointId: string;
    supportsImages: boolean;
    apiEndpoint: ModelEndpointPath;
  };
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<{ ok: boolean; tools: readonly string[]; error?: string }> {
  const startedAt = options.now();
  const { config, model, endpoint, fetchImpl } = options;
  const body = JSON.stringify({
    baseUrl: endpoint.baseUrl,
    model,
    apiKey: endpoint.apiKey,
    supportsImages: endpoint.supportsImages,
    apiEndpoint: endpoint.apiEndpoint,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PI_AGENT_PREFLIGHT_HEALTH_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(`${config.baseUrl}/probe-session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.internalToken}`,
        'Content-Type': 'application/json',
      },
      body,
      signal: controller.signal,
    });
    if (!response.ok) {
      let message = `Per-model SDK probe rejected with HTTP ${response.status}`;
      const parsed: any = await response.json().catch(() => null);
      if (parsed && parsed.error && typeof parsed.error.message === 'string') message = parsed.error.message;
      return { ok: false, tools: [], error: message };
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!payload || typeof payload !== 'object') {
      return { ok: false, tools: [], error: 'Per-model SDK probe returned an invalid JSON body' };
    }
    const record = payload as { ok?: unknown; tools?: unknown; error?: unknown };
    if (record.ok !== true) {
      const detail = typeof record.error === 'string' ? record.error : 'no reason given';
      return { ok: false, tools: [], error: detail };
    }
    const tools = Array.isArray(record.tools) ? (record.tools as unknown[]).map(String) : [];
    const allowlistOk =
      tools.length === PI_AGENT_EXPECTED_TOOL_ALLOWLIST.length &&
      tools.every((tool) => PI_AGENT_EXPECTED_TOOL_ALLOWLIST.includes(tool));
    if (!allowlistOk) {
      return { ok: false, tools, error: `effective tool allowlist ${JSON.stringify(tools)} (expected ${JSON.stringify(PI_AGENT_EXPECTED_TOOL_ALLOWLIST)})` };
    }
    return { ok: true, tools };
  } catch (error) {
    return { ok: false, tools: [], error: error instanceof Error ? error.message : String(error) };
  } finally {
    // Clear the 5s abort timer as soon as the probe settles; it only exists to
    // bound the fetch and must not linger for the rest of its duration.
    clearTimeout(timer);
  }
}

async function runWebSearchSmoke(options: {
  config: { baseUrl: string; internalToken: string };
  provider: PiPreflightProvider;
  model: string;
  endpoint: {
    baseUrl: string;
    apiKey: string;
    endpointId: string;
    supportsImages: boolean;
    apiEndpoint: ModelEndpointPath;
  };
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<PreflightCheck> {
  const startedAt = options.now();
  const { config, model, endpoint, fetchImpl } = options;
  const body = JSON.stringify({
    // The bridge keeps completed turn_ids for its idempotency window. A
    // preflight can be run repeatedly within that window, so diagnostic turns
    // must not reuse fixed ids or a later Run Again is rejected as a duplicate
    // even though the bridge and search path are healthy.
    conversation_id: randomUUID(),
    turn_id: randomUUID(),
    provider: options.provider,
    model,
    api_endpoint: endpoint.apiEndpoint,
    history: [],
    input: PI_AGENT_PREFLIGHT_SMOKE_INPUT,
    endpoint: {
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      supportsImages: endpoint.supportsImages,
      apiEndpoint: endpoint.apiEndpoint,
    },
  });

  let observation = makeObservation();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PI_AGENT_PREFLIGHT_SMOKE_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(`${config.baseUrl}/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.internalToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-principal-id': 'preflight',
        'x-request-id': crypto.randomUUID(),
      },
      body,
      signal: controller.signal,
    });
    if (!response.ok) {
      let message = `Bridge rejected the smoke turn with HTTP ${response.status}`;
      const parsed: any = await response.json().catch(() => null);
      if (parsed && parsed.error && typeof parsed.error.message === 'string') message = parsed.error.message;
      return failedCheck(ID.smoke, GROUP, NODES.smoke.label, new Error(message), startedAt, NODES.smoke.parentId);
    }
    if (!response.body) {
      throw new Error('Bridge smoke returned no body');
    }
    let sawCompleted = false;
    let sawFailed = false;
    await consumeSseStream(response.body, (payload) => {
      applyPayload(observation, payload);
      if (payload.type === 'response.completed') sawCompleted = true;
      if (payload.type === 'response.failed') sawFailed = true;
    });
    if (!sawCompleted && !sawFailed) {
      return failedCheck(ID.smoke, GROUP, NODES.smoke.label, new Error('Bridge smoke ended without a terminal event.'), startedAt, NODES.smoke.parentId);
    }
    if (observation.terminal === 'failed') {
      return failedCheck(ID.smoke, GROUP, NODES.smoke.label, new Error(`Bridge smoke failed with code ${observation.failureCode}.`), startedAt, NODES.smoke.parentId);
    }
    return evaluateObservation(observation, startedAt);
  } catch (error) {
    return failedCheck(ID.smoke, GROUP, NODES.smoke.label, error, startedAt, NODES.smoke.parentId);
  } finally {
    // Clear the smoke abort timer as soon as the turn settles.
    clearTimeout(timer);
  }
}

function evaluateObservation(obs: SmokeObservation, startedAt: number): PreflightCheck {
  const failures: string[] = [];
  if (!obs.searchStarted) failures.push('no web_search.started event was observed');
  if (!obs.searchCompleted) failures.push('no web_search.completed event was observed');
  if (obs.safeSources.length === 0) failures.push('no safe public HTTP(S) source URL was produced');
  if (!obs.sawTextDelta) failures.push('no model continuation text was observed');
  if (typeof obs.usage.modelCalls !== 'number' || obs.usage.modelCalls < 2) failures.push(`expected at least 2 model calls, observed ${obs.usage.modelCalls ?? 'none'}`);
  if (obs.usage.searchCalls !== 1) failures.push(`expected exactly 1 search call, observed ${obs.usage.searchCalls ?? 'none'}`);
  const usageOk = obs.usage.inputTokens !== null && obs.usage.outputTokens !== null;
  if (!usageOk) failures.push('aggregate usage record is missing or malformed');

  if (failures.length > 0) {
    return failedCheck(ID.smoke, GROUP, NODES.smoke.label, new Error(`Smoke failed: ${failures.join('; ')}.`), startedAt, NODES.smoke.parentId);
  }
  const hostnames = [...new Set(obs.safeSources.map((source) => source.hostname))].slice(0, 5).join(', ');
  const usageText = `${obs.usage.inputTokens}+${obs.usage.outputTokens} tokens across ${obs.usage.modelCalls ?? 0} model call(s), ${obs.usage.searchCalls ?? 0} search call(s)`;
  return check(
    ID.smoke,
    GROUP,
    NODES.smoke.label,
    'pass',
    `${obs.queryCount} queried, ${obs.safeSources.length} safe source(s) (${hostnames || 'none'}); ${usageText}.`,
    startedAt,
    NODES.smoke.parentId,
  );
}
