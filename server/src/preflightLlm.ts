import { createHash, randomUUID } from 'node:crypto';
import { Agent, type Dispatcher } from 'undici';
import type {
  ModelEndpointPath,
  ProviderCatalogState,
  ProviderModel,
} from './providerCatalog';
import { getActiveProviders, type Provider } from './providers';
import type { SelfHostEndpointRecord } from './selfHostEndpoints';
import type {
  PreflightCheck,
  PreflightNode,
  PreflightProfile,
  PreflightProfiles,
} from './preflightTypes';

export const DEFAULT_PREFLIGHT_PROFILES: Record<Provider, PreflightProfile> = {
  'self-host': 'full',
  'openai-codex': 'quick',
  copilot: 'quick',
  azure: 'quick',
  deepseek: 'quick',
  gemini: 'quick',
};

export type PreflightContextProfile = 'small' | 'near-limit';
export type PreflightRouteScope = 'direct' | 'scoped' | 'unscoped';
export type LlmPreflightCaseKind = 'baseline' | 'reasoning' | 'stream' | 'near-limit' | 'long-prefill' | 'route' | 'switch-compat';

export interface LlmPreflightCase {
  id: string;
  provider: Provider;
  modelId: string;
  model: ProviderModel;
  endpointPath: ModelEndpointPath;
  physicalEndpointId?: string;
  physicalEndpointName?: string;
  routeScope: PreflightRouteScope;
  kind: LlmPreflightCaseKind;
  /** Route the through-Hub probe through the public (Cloudflare-fronted) address instead of loopback. */
  viaPublicEdge: boolean;
  stream: boolean;
  reasoningEffort?: string;
  contextProfile: PreflightContextProfile;
  contextTargetTokens?: number;
  contextWindowTokens?: number;
  parentId: string;
  prerequisiteCaseId?: string;
  label: string;
}

interface CapabilityTarget {
  provider: Provider;
  model: ProviderModel;
  endpointPath: ModelEndpointPath;
  physicalEndpointId?: string;
  physicalEndpointName?: string;
  routeScope: 'direct' | 'scoped' | 'unscoped';
  parentId: string;
}

const SMALL_PROMPT = 'Reply with exactly OK.';
const SWITCH_COMPAT_INSTRUCTIONS = 'You are Codex, a coding agent.';
const MAX_OUTPUT_TOKENS = 16;
// Responses counts reasoning against the output cap. Reserve enough room for
// the short answer and a completed event, rather than truncating thinking.
const RESPONSES_MAX_OUTPUT_TOKENS = 512;
/**
 * Output reserve for the model-level near-limit and long-prefill probes.
 * Those probes carry the endpoint's cheapest advertised reasoning effort
 * (long-context work prefers the lowest reasoning tier for speed: the expensive
 * prefill does not spend high-tier thinking tokens, see cheapReasoningEffort),
 * so some models still consume output tokens on thinking before producing the
 * content-anchor reply. The legacy 16-token cap left zero content room on vLLM
 * builds that count thinking tokens against the output cap (v0.28.0), turning
 * every model-level probe red with an empty anchor even though long-context
 * ingestion worked. 512 tokens keeps a real content margin while staying cheap;
 * a probe that still cannot echo the anchor is a genuine thinking degeneration.
 */
const NEAR_LIMIT_MAX_OUTPUT_TOKENS = 512;
const NEAR_LIMIT_PERCENT = 0.95;
/**
 * Context share for the through-Hub long-prefill probe (kind
 * 'long-prefill'). Sized for the 2026-08-27 incident regression window:
 * large-model prefill at ~55% context exceeds the legacy single 120s wall
 * that killed the near-context Claude Code requests, while staying
 * comfortably inside the 900s first-byte budget the fix restores.
 */
export const HUB_LONG_PREFILL_CONTEXT_PERCENT = 0.55;
const MAX_PROMPT_BYTES = 8 * 1024 * 1024;
const HUB_LONG_PREFILL_ENDPOINTS: ModelEndpointPath[] = [
  '/messages',
  '/responses',
  '/chat/completions',
];
const SMALL_TIMEOUT_MS = 120_000;
const NEAR_LIMIT_TIMEOUT_MS = 20 * 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_REASON_LENGTH = 500;
const HUB_PROBE_INTERVAL_MS = 550;
const NEAR_LIMIT_ENDPOINT_PREFERENCE: ModelEndpointPath[] = [
  '/responses',
  '/chat/completions',
  '/messages',
];
// Temporarily gate the expensive long-context probes. Set
// PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES=true to restore direct near-limit and
// Hub/public-edge long-prefill coverage without changing the case runner.
const nearLimitProbesEnabled = () =>
  process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES === 'true';
const nearLimitDispatcher = new Agent({
  headersTimeout: NEAR_LIMIT_TIMEOUT_MS,
  bodyTimeout: NEAR_LIMIT_TIMEOUT_MS,
});

export function normalizePreflightProfiles(input: unknown): PreflightProfiles {
  const source = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  return Object.fromEntries(getActiveProviders().map((provider) => {
    const requested = source[provider];
    // 'extended' was retired when it merged into 'full'; stored snapshots and
    // older Admin clients still send it, so normalize instead of rejecting.
    if (requested === 'quick' || requested === 'full') return [provider, requested];
    if (requested === 'extended') return [provider, 'full'];
    return [provider, DEFAULT_PREFLIGHT_PROFILES[provider]];
  })) as PreflightProfiles;
}

function stringValues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const value = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && typeof (item as any).effort === 'string'
        ? (item as any).effort
        : '';
    const normalized = value.trim();
    if (!normalized || normalized === 'off' || seen.has(normalized)) continue;
    seen.add(normalized);
    values.push(normalized);
  }
  return values;
}

export function reasoningEffortsForPreflightModel(
  model: ProviderModel,
  endpointPath: ModelEndpointPath,
): string[] {
  const supports = model.capabilities && typeof model.capabilities === 'object'
    ? (model.capabilities as any).supports
    : null;
  const byEndpoint = supports?.reasoning_effort_by_endpoint;
  if (byEndpoint && typeof byEndpoint === 'object' && !Array.isArray(byEndpoint)
    && Object.prototype.hasOwnProperty.call(byEndpoint, endpointPath)) {
    return stringValues(byEndpoint[endpointPath]);
  }
  const upstream = stringValues(model.supported_reasoning_levels);
  return upstream.length > 0 ? upstream : stringValues(supports?.reasoning_effort);
}

function representativeEffort(model: ProviderModel, efforts: string[]): string | undefined {
  const declared = typeof model.default_reasoning_level === 'string'
    ? model.default_reasoning_level
    : undefined;
  const preferred = model.provider === 'openai-codex' && ['gpt-6-luna', 'gpt-5.6-luna'].includes(model.id)
    ? 'xhigh'
    : declared;
  if (preferred && efforts.includes(preferred)) return preferred;
  for (const preferred of ['medium', 'high', 'low', 'xhigh', 'minimal', 'none', 'max']) {
    if (efforts.includes(preferred)) return preferred;
  }
  return efforts[0];
}

/**
 * Cheapest effort for the expensive long-context probes (near-limit and
 * long-prefill). Advertised effort lists are ordered low-to-high (the
 * registry and the Codex projection keep them ascending), so the first
 * element is the lowest tier: thinking consumes the least time and the least
 * output reserve on the large prefill. Returns undefined when nothing is
 * advertised, and callers then omit the reasoning field entirely (no
 * reasoning at all).
 */
function cheapReasoningEffort(efforts: string[]): string | undefined {
  return efforts[0];
}

function safeId(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `${normalized || 'target'}-${(hash >>> 0).toString(36)}`;
}

function apiLabel(path: ModelEndpointPath): string {
  if (path === '/chat/completions') return 'Chat Completions';
  if (path === '/responses') return 'Responses';
  return 'Messages';
}

function scopeLabel(scope: PreflightRouteScope): string {
  if (scope === 'direct') return 'Native endpoint';
  return scope === 'scoped' ? 'Provider-scoped route' : 'Unscoped route';
}

function targetKey(target: {
  provider: Provider;
  model: ProviderModel;
  endpointPath: ModelEndpointPath;
  physicalEndpointId?: string;
  routeScope: PreflightRouteScope;
}): string {
  return safeId([
    target.provider,
    target.physicalEndpointId ?? 'provider',
    target.model.id,
    target.endpointPath,
    target.routeScope,
  ].join(':'));
}

function createCase(
  target: CapabilityTarget,
  kind: LlmPreflightCaseKind,
  options: {
    stream?: boolean;
    reasoningEffort?: string;
    contextProfile?: PreflightContextProfile;
    contextTargetTokens?: number;
    contextWindowTokens?: number;
    routeScope?: PreflightRouteScope;
    prerequisiteCaseId?: string;
    viaPublicEdge?: boolean;
  } = {},
): LlmPreflightCase {
  const routeScope = options.routeScope ?? target.routeScope;
  const effortSuffix = options.reasoningEffort ? `.${safeId(options.reasoningEffort)}` : '';
  const edgeSuffix = options.viaPublicEdge ? '.public' : '';
  const id = `provider.e2e.${targetKey({ ...target, routeScope })}.${kind}${effortSuffix}${edgeSuffix}.${options.stream ? 'stream' : 'json'}`;
  let detail = 'Baseline';
  if (kind === 'reasoning') {
    detail = `Reasoning ${options.reasoningEffort}`;
  } else if (kind === 'stream') {
    detail = 'Streaming';
  } else if (kind === 'near-limit') {
    detail = 'Near-limit context';
    if (options.contextTargetTokens !== undefined && options.contextWindowTokens !== undefined) {
      detail += ` · ${options.contextTargetTokens.toLocaleString('en-US')}`
        + ` / ${options.contextWindowTokens.toLocaleString('en-US')} tokens`;
    }
  } else if (kind === 'long-prefill') {
    detail = options.viaPublicEdge
      ? `Long prefill via public edge (${Math.round(HUB_LONG_PREFILL_CONTEXT_PERCENT * 100)}% context)`
      : `Long prefill via Hub (${Math.round(HUB_LONG_PREFILL_CONTEXT_PERCENT * 100)}% context)`;
    if (options.contextTargetTokens !== undefined && options.contextWindowTokens !== undefined) {
      detail += ` · ${options.contextTargetTokens.toLocaleString('en-US')}`
        + ` / ${options.contextWindowTokens.toLocaleString('en-US')} tokens`;
    }
  } else if (kind === 'route') {
    detail = `${scopeLabel(routeScope)} · ${options.stream ? 'Stream' : 'Non-stream'}`;
  } else if (kind === 'switch-compat') {
    detail = 'Model-switch transcript compatibility';
  }
  return {
    id,
    provider: target.provider,
    modelId: target.model.id,
    model: target.model,
    endpointPath: target.endpointPath,
    physicalEndpointId: target.physicalEndpointId,
    physicalEndpointName: target.physicalEndpointName,
    routeScope,
    kind,
    stream: options.stream ?? false,
    reasoningEffort: options.reasoningEffort,
    contextProfile: options.contextProfile ?? 'small',
    contextTargetTokens: options.contextTargetTokens,
    contextWindowTokens: options.contextWindowTokens,
    parentId: options.prerequisiteCaseId ?? target.parentId,
    prerequisiteCaseId: options.prerequisiteCaseId,
    viaPublicEdge: options.viaPublicEdge ?? false,
    label: `${target.model.id} · ${apiLabel(target.endpointPath)} · ${detail}`,
  };
}

function representativeModelsByPath(state: ProviderCatalogState): Array<{ model: ProviderModel; path: ModelEndpointPath }> {
  const selected = new Map<ModelEndpointPath, ProviderModel>();
  const models = state.provider === 'openai-codex'
    ? [
        ...state.models.filter((model) => model.id === 'gpt-6-luna'),
        ...state.models.filter((model) => model.id === 'gpt-5.6-luna'),
        ...state.models.filter((model) => model.id !== 'gpt-6-luna' && model.id !== 'gpt-5.6-luna'),
      ]
    : state.models;
  for (const model of models) {
    for (const endpoint of model.supported_endpoints) {
      if (!selected.has(endpoint.path)) selected.set(endpoint.path, model);
    }
  }
  return [...selected.entries()].map(([path, model]) => ({ model, path }));
}

function fullTargets(state: ProviderCatalogState): CapabilityTarget[] {
  if (state.provider === 'self-host') {
    const endpointTargets = (state.endpointDetails ?? []).flatMap((endpoint) => {
      if (!endpoint.enabled || !endpoint.available) return [];
      return endpoint.models.flatMap((model) => model.supported_endpoints.map((supported) => ({
        provider: state.provider,
        model,
        endpointPath: supported.path,
        physicalEndpointId: endpoint.id,
        physicalEndpointName: endpoint.name,
        routeScope: 'direct' as const,
        parentId: `provider.endpoint.${endpoint.id}`,
      })));
    });
    if (endpointTargets.length > 0 || (state.endpointDetails?.length ?? 0) > 0) return endpointTargets;
    // The legacy SELF_HOST_BASE_URL path has no endpointDetails collection.
    // Keep Full useful by exercising its models through the scoped Hub route.
  }
  return state.models.flatMap((model) => model.supported_endpoints.map((supported) => ({
    provider: state.provider,
    model,
    endpointPath: supported.path,
    routeScope: 'scoped' as const,
    parentId: `provider.catalog.${state.provider}`,
  })));
}

function logicalModelTargetKey(target: CapabilityTarget): string {
  return JSON.stringify([
    target.provider,
    target.physicalEndpointId ?? null,
    target.model.id,
  ]);
}

function preferredNearLimitTarget(
  targets: Array<{
    target: CapabilityTarget;
    baselineId: string;
  }>,
) {
  return NEAR_LIMIT_ENDPOINT_PREFERENCE
    .map((endpointPath) => targets.find((item) => item.target.endpointPath === endpointPath))
    .find((item) => item !== undefined);
}

function supportsResponses(model: ProviderModel): boolean {
  return model.supported_endpoints.some((endpoint) => endpoint.path === '/responses');
}

function isQwenModel(model: ProviderModel): boolean {
  return /qwen/i.test(`${model.id} ${typeof model.root === 'string' ? model.root : ''}`);
}

/**
 * Select one cheap, representative self-host Responses model for the
 * model-switch transcript probe. This intentionally does not multiply the
 * probe by model or physical endpoint: the normalizer is Hub-side and the
 * unscoped route exercises the same endpoint resolver users hit after a
 * model switch.
 */
function switchCompatibilityTarget(state: ProviderCatalogState): CapabilityTarget | undefined {
  if (state.provider !== 'self-host') return undefined;
  const candidates = state.models.filter(supportsResponses);
  const model = candidates.find((candidate) => candidate.id === 'qwen3.8-27b-nvfp4')
    ?? candidates.find(isQwenModel)
    ?? candidates[0];
  if (!model) return undefined;
  return {
    provider: state.provider,
    model,
    endpointPath: '/responses',
    routeScope: 'unscoped',
    parentId: `provider.catalog.${state.provider}`,
  };
}

function routeCases(state: ProviderCatalogState, scoped: boolean): LlmPreflightCase[] {
  const rows: LlmPreflightCase[] = [];
  for (const { model, path } of representativeModelsByPath(state)) {
    const target: CapabilityTarget = {
      provider: state.provider,
      model,
      endpointPath: path,
      routeScope: 'scoped',
      parentId: `provider.catalog.${state.provider}`,
    };
    const effort = representativeEffort(model, reasoningEffortsForPreflightModel(model, path));
    if (scoped) {
      rows.push(
        createCase(target, 'route', { routeScope: 'scoped', reasoningEffort: effort }),
        createCase(target, 'route', { routeScope: 'scoped', reasoningEffort: effort, stream: true }),
      );
    }
    rows.push(
      createCase(target, 'route', { routeScope: 'unscoped', reasoningEffort: effort }),
      createCase(target, 'route', { routeScope: 'unscoped', reasoningEffort: effort, stream: true }),
    );
  }
  return rows;
}

export function buildProviderPreflightCases(
  states: ProviderCatalogState[],
  profiles: PreflightProfiles,
): LlmPreflightCase[] {
  const cases: LlmPreflightCase[] = [];
  const activeProviders = new Set(getActiveProviders());
  for (const state of states) {
    if (!activeProviders.has(state.provider)) continue;
    if (!state.configured || !state.available || state.models.length === 0) continue;
    const switchTarget = switchCompatibilityTarget(state);
    if (switchTarget) cases.push(createCase(switchTarget, 'switch-compat', { stream: true }));
    if ((profiles[state.provider] ?? DEFAULT_PREFLIGHT_PROFILES[state.provider]) === 'quick') {
      cases.push(...routeCases(state, true));
      continue;
    }

    const nearLimitTargets = new Map<string, Array<{
      target: CapabilityTarget;
      baselineId: string;
    }>>();
    const runNearLimitProbes = nearLimitProbesEnabled();
    for (const target of fullTargets(state)) {
      const efforts = reasoningEffortsForPreflightModel(target.model, target.endpointPath);
      const representative = representativeEffort(target.model, efforts);
      const baseline = createCase(target, 'baseline');
      cases.push(baseline);
      // The effort matrix is not a preflight concern: the compatibility layer
      // declares its tiers and its own tests prove the hub reads them back.
      // A run pings one representative effort, then adds the off special case,
      // which is the branch a declaration cannot prove (spec 42, spec 60).
      cases.push(createCase(target, 'reasoning', {
        reasoningEffort: representative,
        prerequisiteCaseId: baseline.id,
      }));
      if (efforts.includes('none')) {
        cases.push(createCase(target, 'reasoning', {
          reasoningEffort: 'none',
          prerequisiteCaseId: baseline.id,
        }));
      }
      cases.push(
        createCase(target, 'stream', {
          stream: true,
          reasoningEffort: representative,
          prerequisiteCaseId: baseline.id,
        }),
      );
      if (!runNearLimitProbes) continue;
      const groupKey = logicalModelTargetKey(target);
      const group = nearLimitTargets.get(groupKey) ?? [];
      group.push({ target, baselineId: baseline.id });
      nearLimitTargets.set(groupKey, group);
    }
    // Self-host capability probes are endpoint-direct, so both public route
    // forms still need smoke coverage. Subscription-provider capability probes
    // already cover the scoped route; only the unscoped alias is additional.
    const capabilityUsesDirectRoutes = state.provider === 'self-host'
      && (state.endpointDetails?.some((endpoint) => endpoint.enabled && endpoint.available) ?? false);

    for (const targets of nearLimitTargets.values()) {
      const selected = preferredNearLimitTarget(targets);
      if (!selected) continue;
      const contextWindowTokens = contextWindow(selected.target.model);
      cases.push(createCase(selected.target, 'near-limit', {
        reasoningEffort: cheapReasoningEffort(
          reasoningEffortsForPreflightModel(selected.target.model, selected.target.endpointPath),
        ),
        contextProfile: 'near-limit',
        contextTargetTokens: nearLimitTargetTokens(contextWindowTokens),
        contextWindowTokens,
        prerequisiteCaseId: selected.baselineId,
      }));
    }

    // Incident 2026-08-27 regression window: the direct near-limit cases hit
    // vLLM itself and never cross the Hub upstream wall. When capability
    // probes are endpoint-direct, add one streaming through-Hub probe per
    // model (unscoped route) at ~55% context so a wall regression below
    // realistic large-model TTFT shows up red here instead of in production.
    if (runNearLimitProbes && capabilityUsesDirectRoutes) {
      for (const targets of nearLimitTargets.values()) {
        const hubSelected = HUB_LONG_PREFILL_ENDPOINTS
          .map((endpointPath) => targets.find((item) => item.target.endpointPath === endpointPath))
          .find((item) => item !== undefined);
        if (!hubSelected) continue;
        const windowTokens = contextWindow(hubSelected.target.model);
        const hubProbeOptions = {
          stream: true,
          reasoningEffort: cheapReasoningEffort(
            reasoningEffortsForPreflightModel(hubSelected.target.model, hubSelected.target.endpointPath),
          ),
          contextProfile: 'near-limit' as const,
          contextTargetTokens: Math.max(1, Math.floor(windowTokens * HUB_LONG_PREFILL_CONTEXT_PERCENT) - NEAR_LIMIT_MAX_OUTPUT_TOKENS),
          contextWindowTokens: windowTokens,
          routeScope: 'unscoped' as const,
        };
        cases.push(createCase({ ...hubSelected.target, routeScope: 'unscoped' }, 'long-prefill', hubProbeOptions));
        // Public-edge twin (same size and shape, only the origin differs):
        // the loopback probe proves the Hub budget, this one proves the same
        // request survives the Cloudflare-fronted address users actually hit.
        cases.push(createCase(
          { ...hubSelected.target, routeScope: 'unscoped' },
          'long-prefill',
          { ...hubProbeOptions, viaPublicEdge: true },
        ));
      }
    }

    cases.push(...routeCases(state, capabilityUsesDirectRoutes));
  }
  return cases;
}

function contextWindow(model: ProviderModel): number {
  const values = [
    (model.capabilities as any)?.limits?.max_context_window_tokens,
    (model.capabilities as any)?.limits?.max_prompt_tokens,
    (model.limits as any)?.context,
    model.context_length,
    model.context_window,
    model.max_model_len,
  ];
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 128_000;
}

function nearLimitTargetTokens(contextWindowTokens: number): number {
  return Math.max(1, Math.floor(contextWindowTokens * NEAR_LIMIT_PERCENT) - NEAR_LIMIT_MAX_OUTPUT_TOKENS);
}

/**
 * Eight lowercase hex characters derived from the run and case nonces. The
 * near-limit prompts instruct the model to echo this token back exactly, so a
 * passing case demonstrates that the prompt tail (the instruction sits at the
 * end of a multi-hundred-thousand-token prompt) reached the model — a plain
 * "OK" reply would not prove ingestion of the prompt end.
 */
function anchorTokenFor(runNonce: string, caseId: string): string {
  return createHash('sha256').update(`${runNonce}:${caseId}`).digest('hex').slice(0, 8);
}

/**
 * Public edge base URL for the public-edge probe variant. Resolves to the
 * instance's PUBLIC_DOMAIN over HTTPS (the Cloudflare-fronted address real
 * users hit). When no domain is set the public-edge case is skipped.
 */
export function defaultPublicHubBaseUrl(): string | undefined {
  const domain = process.env.PUBLIC_DOMAIN?.trim().replace(/\/+$/, '').replace(/^https?:\/\//, '');
  if (domain) return `https://${domain}`;
  return undefined;
}

function promptForCase(
  row: LlmPreflightCase,
  runNonce: string,
): { text: string; targetTokens?: number; limitedByBytes?: boolean; anchor: string | null } {
  if (row.contextProfile === 'small') return { text: SMALL_PROMPT, anchor: null };
  const targetTokens = row.contextTargetTokens
    ?? nearLimitTargetTokens(row.contextWindowTokens ?? contextWindow(row.model));
  const prefix = 'Preflight near-limit probe.\n';
  const anchor = anchorTokenFor(runNonce, row.id);
  const suffix = `\nPreflight run marker ${runNonce}:${row.id}.\nReply with exactly ${anchor}.`;
  const repetitions = Math.min(
    targetTokens,
    Math.max(0, Math.floor((MAX_PROMPT_BYTES - prefix.length - suffix.length) / 2)),
  );
  return {
    text: `${prefix}${'x '.repeat(repetitions)}${suffix}`,
    targetTokens,
    limitedByBytes: repetitions < targetTokens,
    anchor,
  };
}

function outputTokenLimit(row: Pick<LlmPreflightCase, 'contextProfile' | 'endpointPath'>): number {
  if (row.contextProfile === 'near-limit') return NEAR_LIMIT_MAX_OUTPUT_TOKENS;
  return row.endpointPath === '/responses' ? RESPONSES_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
}

function requestBody(row: LlmPreflightCase, prompt: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    model: row.modelId,
    stream: row.stream,
  };
  if (row.kind === 'switch-compat') {
    return {
      ...base,
      instructions: SWITCH_COMPAT_INSTRUCTIONS,
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Keep the answer concise.' }],
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Earlier user turn.' }],
        },
        {
          type: 'message',
          role: 'assistant',
          // Historical assistant content is sent back as input, so use the
          // request-side block type rather than the response-side
          // `output_text` representation.
          content: [{ type: 'input_text', text: 'Earlier answer.' }],
        },
        {
          type: 'function_call_output',
          role: 'tool',
          call_id: 'preflight-switch-call',
          output: 'Earlier tool result.',
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: prompt }],
        },
      ],
      max_output_tokens: outputTokenLimit(row),
    };
  }
  if (row.endpointPath === '/responses') {
    base.input = prompt;
    if (row.provider !== 'openai-codex') base.max_output_tokens = outputTokenLimit(row);
    if (row.reasoningEffort) base.reasoning = { effort: row.reasoningEffort };
    return base;
  }
  base.messages = [{ role: 'user', content: prompt }];
  if (row.endpointPath === '/chat/completions') {
    if (row.provider !== 'openai-codex') {
      base[row.provider === 'self-host' || row.provider === 'deepseek' ? 'max_tokens' : 'max_completion_tokens'] = outputTokenLimit(row);
    }
    if (row.reasoningEffort) base.reasoning_effort = row.reasoningEffort;
    return base;
  }
  base.max_tokens = outputTokenLimit(row);
  if (row.reasoningEffort === 'none') {
    // Off is this API's own disabled value, not an omitted field: omitting
    // leaves thinking at the engine's default (spec 60).
    base.thinking = { type: 'disabled' };
  } else if (row.reasoningEffort) {
    base.thinking = { type: 'adaptive' };
    base.output_config = { effort: row.reasoningEffort };
  }
  return base;
}

/**
 * Names the thinking artifact an off request must not produce, or null when the
 * response carries none. An engine that ignored the off field still answers, so
 * only the response proves the branch.
 */
function thinkingArtifact(raw: string, endpointPath: ModelEndpointPath): string | null {
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const reasoningTokens = parsed?.usage?.output_tokens_details?.reasoning_tokens
    ?? parsed?.usage?.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoningTokens === 'number' && reasoningTokens > 0) return 'reasoning tokens';
  if (endpointPath === '/messages') {
    const block = (Array.isArray(parsed?.content) ? parsed.content : [])
      .find((item: any) => item?.type === 'thinking' || item?.type === 'redacted_thinking');
    return block ? `${block.type} block` : null;
  }
  if (endpointPath === '/chat/completions') {
    const message = (Array.isArray(parsed?.choices) ? parsed.choices : [])[0]?.message ?? {};
    return typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0
      ? 'reasoning_content' : message.reasoning ? 'reasoning' : null;
  }
  const item = (Array.isArray(parsed?.output) ? parsed.output : []).find((entry: any) => entry?.type === 'reasoning');
  return item ? 'reasoning item' : null;
}

async function limitedResponseText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let value = '';
  try {
    while (value.length < MAX_RESPONSE_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      value += decoder.decode(next.value, { stream: true });
    }
    if (value.length >= MAX_RESPONSE_BYTES) throw new Error(`response exceeded ${MAX_RESPONSE_BYTES} bytes`);
    value += decoder.decode();
    return value;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function streamFailure(raw: string): string | null {
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data);
      const type = typeof parsed?.type === 'string' ? parsed.type : '';
      if (parsed?.error || parsed?.response?.error || type === 'error' || type.endsWith('.failed')) {
        return JSON.stringify(parsed?.error ?? parsed?.response?.error ?? parsed).slice(0, 300);
      }
    } catch {
      // Some compatible servers send plain-text data frames. Presence of the
      // frame still proves the streaming route; only explicit errors fail.
    }
  }
  return null;
}

function streamCompleted(raw: string, endpointPath: ModelEndpointPath): boolean {
  if (endpointPath === '/chat/completions') {
    return /data:\s*\[DONE\]/.test(raw) || /"finish_reason"\s*:\s*"[^"]+"/.test(raw);
  }
  if (endpointPath === '/messages') {
    return /event:\s*message_stop/.test(raw) || /"type"\s*:\s*"message_stop"/.test(raw);
  }
  return /event:\s*response\.completed/.test(raw) || /"type"\s*:\s*"response\.completed"/.test(raw);
}

function validateResponse(
  response: Response,
  raw: string,
  endpointPath: ModelEndpointPath,
  stream: boolean,
): string | null {
  if (!response.ok) return `HTTP ${response.status}: ${raw.trim().slice(0, 300) || response.statusText}`;
  if (!raw.trim()) return 'Upstream returned an empty response body.';
  if (stream) {
    const contentType = response.headers.get('content-type') ?? '';
    if (!/(^|\n)(data:|event:)/.test(raw)) {
      return `Streaming response was not SSE (${contentType || 'no content type'}).`;
    }
    const failure = streamFailure(raw);
    if (failure) return failure;
    if (!streamCompleted(raw, endpointPath)) return `Streaming ${apiLabel(endpointPath)} response did not complete.`;
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error) return JSON.stringify(parsed.error).slice(0, 300);
    if (parsed?.status === 'failed') return JSON.stringify(parsed).slice(0, 300);
    const hasOutput = endpointPath === '/chat/completions'
      ? Array.isArray(parsed?.choices) && parsed.choices.length > 0
      : endpointPath === '/messages'
        ? Array.isArray(parsed?.content) && parsed.content.length > 0
        : (Array.isArray(parsed?.output) && parsed.output.length > 0)
          || (typeof parsed?.output_text === 'string' && parsed.output_text.length > 0);
    if (!hasOutput) return `Response JSON did not contain ${apiLabel(endpointPath)} output.`;
    return null;
  } catch {
    return 'Non-streaming response was not valid JSON.';
  }
}

/**
 * Best-effort extraction of the model's text output for anchor validation.
 * Covers the three wire shapes this Hub speaks (OpenAI chat deltas, Anthropic
 * content_block_delta, OpenAI Responses output_text deltas) plus the final
 * JSON payloads.
 */
function responseText(raw: string, endpointPath: ModelEndpointPath, stream: boolean): string {
  if (!stream) {
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { return ''; }
    if (endpointPath === '/chat/completions') {
      return (Array.isArray(parsed?.choices) ? parsed.choices : [])
        .map((choice: any) => (typeof choice?.message?.content === 'string' ? choice.message.content : ''))
        .join('');
    }
    if (endpointPath === '/messages') {
      return (Array.isArray(parsed?.content) ? parsed.content : [])
        .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
        .map((block: any) => block.text)
        .join('');
    }
    if (typeof parsed?.output_text === 'string') return parsed.output_text;
    return (Array.isArray(parsed?.output) ? parsed.output : [])
      .filter((item: any) => item?.type === 'message' && Array.isArray(item.content))
      .flatMap((item: any) => item.content)
      // OpenAI Responses output messages use 'output_text' blocks.
      .filter((block: any) => (block?.type === 'output_text' || block?.type === 'text')
        && typeof block.text === 'string')
      .map((block: any) => block.text)
      .join('');
  }
  const parts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let parsed: any;
    try { parsed = JSON.parse(data); } catch { continue; }
    if (typeof parsed?.choices?.[0]?.delta?.content === 'string') {
      parts.push(parsed.choices[0].delta.content);
      continue;
    }
    if (parsed?.type === 'content_block_delta' && typeof parsed?.delta?.text === 'string') {
      parts.push(parsed.delta.text);
      continue;
    }
    if (parsed?.type === 'response.output_text.delta' && typeof parsed?.delta === 'string') {
      parts.push(parsed.delta);
    }
  }
  return parts.join('');
}

function usageInputTokens(raw: string, stream: boolean): number | null {
  const candidates: any[] = [];
  if (stream) {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try {
        const parsed = JSON.parse(line.slice(5).trim());
        candidates.push(parsed?.response?.usage, parsed?.usage, parsed?.message?.usage);
      } catch { /* ignore non-JSON SSE data */ }
    }
  } else {
    try {
      const parsed = JSON.parse(raw);
      candidates.push(parsed?.usage);
    } catch { /* validation reports malformed JSON */ }
  }
  for (const usage of candidates) {
    for (const value of [usage?.input_tokens, usage?.prompt_tokens]) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  }
  return null;
}

function preflightNode(row: LlmPreflightCase): PreflightNode {
  return {
    id: row.id,
    group: 'Providers',
    label: row.label,
    parentId: row.parentId,
  };
}

export interface RunLlmPreflightOptions {
  hubBaseUrl: string;
  /** Public (Cloudflare-fronted) Hub origin for the public-edge probe; omit to skip those cases. */
  hubPublicBaseUrl?: string;
  hubApiKey: string;
  selfHostEndpoints: SelfHostEndpointRecord[];
  signal?: AbortSignal;
  onStart?: (node: PreflightNode) => void;
  onResult?: (check: PreflightCheck) => void;
}

function caseUrl(row: LlmPreflightCase, options: RunLlmPreflightOptions): { url: string; apiKey: string } {
  if (row.routeScope === 'direct') {
    const endpoint = options.selfHostEndpoints.find((item) => item.id === row.physicalEndpointId);
    if (!endpoint) throw new Error(`Self-host endpoint '${row.physicalEndpointId}' is no longer configured`);
    return { url: `${endpoint.baseUrl.replace(/\/+$/, '')}${row.endpointPath}`, apiKey: endpoint.apiKey };
  }
  const hubBase = (row.viaPublicEdge ? options.hubPublicBaseUrl : options.hubBaseUrl)?.replace(/\/+$/, '');
  if (!hubBase) {
    throw new Error(row.viaPublicEdge
      ? 'No public base URL configured for the public-edge probe.'
      : 'No Hub base URL configured.');
  }
  const prefix = row.routeScope === 'scoped'
    ? `/api/${row.provider}/v1`
    : '/api/v1';
  return { url: `${hubBase}${prefix}${row.endpointPath}`, apiKey: options.hubApiKey };
}

function skippedCase(row: LlmPreflightCase, reason: string): PreflightCheck {
  return {
    ...preflightNode(row),
    status: 'skipped',
    reason,
    durationMs: 0,
  };
}

function boundedErrorPart(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().slice(0, MAX_ERROR_REASON_LENGTH)
    : '';
}

function preflightErrorReason(error: unknown): string {
  const base = error instanceof Error
    ? error.message
    : String(error);
  if (!error || typeof error !== 'object' || !('cause' in error)) {
    return base.slice(0, MAX_ERROR_REASON_LENGTH);
  }
  const cause = (error as { cause?: unknown }).cause;
  if (!cause || typeof cause !== 'object') {
    return base.slice(0, MAX_ERROR_REASON_LENGTH);
  }
  const name = boundedErrorPart((cause as { name?: unknown }).name);
  const code = boundedErrorPart((cause as { code?: unknown }).code);
  const message = boundedErrorPart((cause as { message?: unknown }).message);
  const identity = name ? `${name}${code ? ` (${code})` : ''}` : code;
  const detail = [identity, message].filter(Boolean).join(': ');
  return (detail ? `${base}: ${detail}` : base).slice(0, MAX_ERROR_REASON_LENGTH);
}

/**
 * Heavy-probe serialization lane key. Only the GPU-heavy cases (the direct
 * near-limit probe and the Hub long-prefill probe) are lane-bound: both
 * measure first-byte/prefill latency against the same GPU budget, so they must
 * not run alongside each other on a physical endpoint — overlapping cold
 * prefills there exceed the budget the probes are validating against
 * (2026-08-28 preview run: 996k + 576k cold prefills overlapped and the 900s
 * wall tripped). Light cases (baseline/reasoning/stream/route) are no longer
 * lane-bound: they launch concurrently, gated only by their baseline
 * prerequisite and the Hub probe-slot pacing.
 */
export function capabilityLaneKey(
  row: Pick<LlmPreflightCase, 'kind' | 'routeScope' | 'physicalEndpointId' | 'physicalEndpointName' | 'provider'>,
): string {
  if (row.kind === 'long-prefill' || row.routeScope === 'direct') {
    return `self-host:${row.physicalEndpointId ?? row.physicalEndpointName ?? 'legacy'}`;
  }
  return `provider:${row.provider}`;
}

export async function runLlmPreflightCases(
  cases: LlmPreflightCase[],
  options: RunLlmPreflightOptions,
): Promise<PreflightCheck[]> {
  options.signal?.throwIfAborted();
  const runNonce = randomUUID();
  const checks: Array<PreflightCheck | undefined> = new Array(cases.length);
  const statusById = new Map<string, PreflightCheck['status']>();
  const hubProbeState = new Map<Provider, {
    lastStartedAt: number;
    hasStarted: boolean;
    queue: Promise<void>;
  }>();

  const waitForHubProbeSlot = (provider: Provider): Promise<void> => {
    const state = hubProbeState.get(provider) ?? {
      lastStartedAt: 0,
      hasStarted: false,
      queue: Promise.resolve(),
    };
    hubProbeState.set(provider, state);
    const scheduled = state.queue.then(async () => {
      const waitMs = !state.hasStarted
        ? 0
        : HUB_PROBE_INTERVAL_MS - (Date.now() - state.lastStartedAt);
      if (waitMs > 0) {
        await new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout>;
          const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
          const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(options.signal?.reason ?? new Error('Preflight cancelled.'));
          };
          const onTimer = () => {
            cleanup();
            resolve();
          };
          timer = setTimeout(onTimer, waitMs);
          if (options.signal?.aborted) {
            onAbort();
            return;
          }
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      options.signal?.throwIfAborted();
      state.lastStartedAt = Date.now();
      state.hasStarted = true;
    });
    state.queue = scheduled.catch(() => undefined);
    return scheduled;
  };

  // Expose every case run as a promise so a dependent child can await its
  // prerequisite's final status instead of snapshotting a baseline that is
  // still in flight (light cases now start concurrently).
  const runById = new Map<string, Promise<void>>();

  const awaitPrerequisite = async (row: LlmPreflightCase): Promise<void> => {
    if (!row.prerequisiteCaseId) return;
    const prereqRun = runById.get(row.prerequisiteCaseId);
    if (prereqRun) await prereqRun.catch(() => undefined);
  };

  const skipCase = (row: LlmPreflightCase, index: number, reason: string): void => {
    const skipped = skippedCase(row, reason);
    checks[index] = skipped;
    statusById.set(row.id, skipped.status);
    options.onResult?.(skipped);
  };

  const runCase = (row: LlmPreflightCase, index: number): Promise<void> => {
    const promise = (async (): Promise<void> => {
      options.signal?.throwIfAborted();
      if (row.viaPublicEdge && !options.hubPublicBaseUrl) {
        skipCase(row, index, 'Skipped: no public base URL configured for this instance.');
        return;
      }
      await awaitPrerequisite(row);
      if (row.prerequisiteCaseId && statusById.get(row.prerequisiteCaseId) !== 'pass') {
        skipCase(row, index, 'Skipped because the model/API baseline did not pass.');
        return;
      }

      options.onStart?.(preflightNode(row));
      const startedAt = Date.now();
      let result: PreflightCheck;
      try {
        if (row.routeScope !== 'direct') {
          await waitForHubProbeSlot(row.provider);
        }
        const target = caseUrl(row, options);
        const prompt = promptForCase(row, runNonce);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
        if (row.endpointPath === '/messages') headers['anthropic-version'] = '2023-06-01';
        const requestInit: RequestInit & { dispatcher?: Dispatcher } = {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody(row, prompt.text)),
          signal: options.signal
            ? AbortSignal.any([
                options.signal,
                AbortSignal.timeout(row.contextProfile === 'near-limit' ? NEAR_LIMIT_TIMEOUT_MS : SMALL_TIMEOUT_MS),
              ])
            : AbortSignal.timeout(row.contextProfile === 'near-limit' ? NEAR_LIMIT_TIMEOUT_MS : SMALL_TIMEOUT_MS),
        };
        if (row.contextProfile === 'near-limit') {
          requestInit.dispatcher = nearLimitDispatcher;
        }
        const response = await fetch(target.url, requestInit);
        const raw = await limitedResponseText(response);
        let failure = validateResponse(response, raw, row.endpointPath, row.stream);
        if (!failure && row.reasoningEffort === 'none' && !row.stream) {
          const leaked = thinkingArtifact(raw, row.endpointPath);
          if (leaked) failure = `Reasoning off probe still produced a ${leaked}, so thinking was not disabled.`;
        }
        if (!failure && row.contextProfile === 'near-limit' && prompt.anchor) {
          const echoed = responseText(raw, row.endpointPath, row.stream).trim();
          if (echoed.replace(/[.\s]+$/, '') !== prompt.anchor) {
            failure = `Content anchor not echoed: expected exactly \"${prompt.anchor}\", got \"${echoed.slice(0, 80)}\". `
              + 'The prompt tail was not demonstrably ingested.';
          }
        }
        const inputTokens = usageInputTokens(raw, row.stream);
        const contextDetail = row.contextProfile === 'near-limit'
          ? ` ${row.kind === 'long-prefill' ? 'Long-prefill probe' : 'Near-limit target'} ${prompt.targetTokens?.toLocaleString()} estimated token(s)`
            + `${inputTokens !== null ? `; upstream reported ${inputTokens.toLocaleString()}` : ''}`
            + `${prompt.limitedByBytes ? '; prompt capped by the Hub preflight payload budget' : ''}.`
          : '';
        result = {
          ...preflightNode(row),
          status: failure ? 'fail' : 'pass',
          reason: failure
            ? failure
            : `${scopeLabel(row.routeScope)} ${row.endpointPath} returned HTTP ${response.status}`
              + `${row.reasoningEffort ? ` with reasoning ${row.reasoningEffort}` : ' without a reasoning field'}.`
              + contextDetail,
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason ?? error;
        result = {
          ...preflightNode(row),
          status: 'fail',
          reason: preflightErrorReason(error),
          durationMs: Date.now() - startedAt,
        };
      }
      checks[index] = result;
      statusById.set(row.id, result.status);
      options.onResult?.(result);
    })();
    runById.set(row.id, promise);
    return promise;
  };

  // GPU-heavy cases: the direct near-limit probe and the Hub long-prefill probe
  // both measure first-byte/prefill latency against the same GPU budget, so
  // they must never overlap on a physical endpoint, and must stay serialized
  // behind each other on that endpoint (2026-08-28 preview regression: a 996k
  // and a 576k cold prefill overlapped and tripped the 900s wall the
  // long-prefill probe validates against).
  const isHeavyProbe = (row: LlmPreflightCase): boolean =>
    row.kind === 'near-limit' || row.kind === 'long-prefill';

  const runCapabilityPhase = async (
    rows: Array<{ row: LlmPreflightCase; index: number }>,
  ): Promise<void> => {
    const light = rows.filter(({ row }) => !isHeavyProbe(row));
    const heavy = rows.filter(({ row }) => isHeavyProbe(row));

    // Light capability probes (baseline/reasoning/stream) are independent once
    // the baseline prerequisite is satisfied, so they launch together; runCase
    // awaits each baseline and skips children whose baseline did not pass.
    await Promise.all(light.map(({ row, index }) => runCase(row, index)));

    // Heavy probes serialize per lane, in case-array order. A heavy probe with
    // a failing prerequisite is skipped and the lane advances.
    const lanes = new Map<string, Array<{ row: LlmPreflightCase; index: number }>>();
    for (const item of heavy) {
      const key = capabilityLaneKey(item.row);
      const lane = lanes.get(key) ?? [];
      lane.push(item);
      lanes.set(key, lane);
    }
    await Promise.all([...lanes.values()].map(async (lane) => {
      for (const item of lane) await runCase(item.row, item.index);
    }));
  };

  const indexed = cases.map((row, index) => ({ row, index }));
  const capabilityCases = indexed.filter(({ row }) => row.kind !== 'route');
  const routeCases = indexed.filter(({ row }) => row.kind === 'route');
  const providers = [...new Set(cases.map((row) => row.provider))];

  await Promise.all(providers.map(async (provider) => {
    await runCapabilityPhase(capabilityCases.filter(({ row }) => row.provider === provider));
    // Route smoke cases are independent lightweight through-Hub probes; they
    // run concurrently after the capability phase, while the Hub probe-slot
    // pacing still staggers same-subscription launches by HUB_PROBE_INTERVAL_MS.
    await Promise.all(
      routeCases.filter(({ row }) => row.provider === provider).map(({ row, index }) => runCase(row, index)),
    );
  }));

  options.signal?.throwIfAborted();
  return checks.filter((row): row is PreflightCheck => !!row);
}
