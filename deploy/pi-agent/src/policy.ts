/**
 * Hub-owned fail-closed `web_search` policy (spec 22 "Search Tool Policy").
 *
 * `pi-web-access` configuration alone is not a sufficient provider boundary
 * because it permits a model-generated `provider` argument and some
 * non-SearXNG providers can operate without an operator API key. This module
 * is the policy core: it is applied at the bridge boundary and mirrored by the
 * real Pi policy extension (`policyExtension.ts`). It always fails closed.
 *
 * The pinned pi-web-access config additionally forces `searchProvider:
 * "searxng"` and `workflow: "none"` (see `config/pi-web-access.config.json`),
 * making this extension defense in depth rather than the only layer.
 *
 * Boundary semantics (spec 22 revision): the client-supplied `provider` is
 * RESPECTED, never silently rewritten — a call whose `provider` is absent or
 * equals the operator-approved value is approved and executes with exactly
 * that provider; any other provider value fails closed with an explicit
 * rejection, so a caller can never believe a search ran through a provider
 * it did not (no silent substitution). `workflow` values beyond `"none"`
 * and `includeContent` remain advertised-but-pinned knobs: the executing
 * extension pins them to `none` / no content flags, because they widen
 * neither the provider boundary nor the fetched surface. Genuinely
 * malformed requests (no usable query, bad knob values, disallowed
 * provider) fail closed, where a corrected retry by the model is needed.
 */

import { createHash } from 'node:crypto';
import { AGENT_ERROR_CODES, type AgentErrorCode } from './contract.js';
import { AGENT_SYSTEM_PROMPT, COMPACTION_INSTRUCTION, SUMMARIZATION_SYSTEM_PROMPT } from './prompts.js';

export const SEARXNG_PROVIDER = 'searxng';
export const EXA_PROVIDER = 'exa';

/**
 * The `provider` values the policy accepts from a client for a given bridge
 * configuration: absent (the default), the operator-selected provider
 * itself, or a Responses-style empty array / array containing only that
 * provider. Every other value is rejected explicitly (fail closed) rather
 * than rewritten, so the executed provider always matches what the caller
 * asked for. The default is searxng; `PI_SEARCH_PROVIDER=exa` flips the
 * bridge to Exa (spec 22 provider-selection revision).
 */
export function allowedSearchProviders(searchProvider: string = SEARXNG_PROVIDER): readonly string[] {
  return searchProvider === EXA_PROVIDER ? [EXA_PROVIDER] : [SEARXNG_PROVIDER];
}

/** Default-instance allowlist (searxng mode). */
export const ALLOWED_SEARCH_PROVIDERS: readonly string[] = allowedSearchProviders();

/**
 * Deterministic stable digest of the effective search policy so the bridge
 * health payload can report one policy version (spec 22 "Observability and
 * Usage"). It covers the allowed provider, tool name, per-turn limits, the
 * pinned argument allowlist and accepted recency knob values, plus the
 * Hub-owned prompt/compaction instructions. Any policy, schema or prompt
 * change shifts the digest; a changed digest means the Hub must re-check its
 * side.
 */
export function computePolicyDigest(searchProvider: string = SEARXNG_PROVIDER): string {
  const material = JSON.stringify({
    provider: allowedSearchProviders(searchProvider)[0],
    tool: SEARCH_TOOL_NAME,
    limits: DEFAULT_SEARCH_LIMITS,
    // The pinned argument allowlist and the accepted recency knob values are
    // part of the effective policy: adding/removing an accepted argument or
    // knob shifts the digest so schema changes stay observable.
    knownArgKeys: [...KNOWN_ARG_KEYS].sort(),
    recencyFilters: [...RECENCY_FILTER_ALLOWED].sort(),
    systemPrompt: AGENT_SYSTEM_PROMPT,
    summarizationPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    compactionInstruction: COMPACTION_INSTRUCTION,
  });
  return createHash('sha256').update(material).digest('hex');
}

/** Accepted `recencyFilter` values (pi-web-access 0.24.1 freshness scoping). */
export const RECENCY_FILTER_ALLOWED: ReadonlySet<string> = new Set(['day', 'week', 'month', 'year']);

export const SEARCH_TOOL_NAME = 'web_search';

/** Initial per-turn limits (spec 22 "Limits"). */
export const DEFAULT_SEARCH_LIMITS = {
  maxSearchCallsPerTurn: 3,
  maxQueriesPerSearch: 2,
  maxQueryCodePoints: 512,
  maxResultsPerQuery: 5,
  maxDomainFiltersPerSearch: 8,
  maxDomainFilterCodePoints: 253,
  maxCombinedOutputBytes: 64 * 1024,
  maxToolRounds: 6,
  searchDeadlineMs: 20_000,
  totalTurnDeadlineMs: 180_000,
  maxSearchRetries: 1,
} as const;

export interface SearchLimits {
  maxSearchCallsPerTurn: number;
  maxQueriesPerSearch: number;
  maxQueryCodePoints: number;
  maxResultsPerQuery: number;
  maxDomainFiltersPerSearch: number;
  maxDomainFilterCodePoints: number;
  maxCombinedOutputBytes: number;
  maxToolRounds: number;
  totalTurnDeadlineMs: number;
}

export type SearchRecencyFilter = 'day' | 'week' | 'month' | 'year';

export type SearchPolicyVerdict =
  | {
      ok: true;
      queries: string[];
      /** The approved provider the executed call is bound to. */
      provider: string;
      maxResults: number;
      /** Safe pi-web-access-native freshness scoping knob, when present. */
      recencyFilter?: SearchRecencyFilter;
      /** Safe pi-web-access-native domain allow/exclude list, when present. */
      domainFilter?: string[];
    }
  | { ok: false; code: AgentErrorCode; reason: string };

export interface SearchPolicyStats {
  searchCalls: number;
  toolRounds: number;
  combinedOutputBytes: number;
  provider: string;
  workflow: 'none';
  queryCount: number;
}

// Pinned pi-web-access 0.24.1 web_search argument set (review item #5): the
// query shape, the provider boundary, the fixed workflow, the result-count
// knob, and the two safe search-scoping knobs (recencyFilter / domainFilter).
// Content/fetch options and every legacy alias (queryList/maxResults/count/
// limit) are deliberately NOT in this set: the policy extension strips them
// at execution so they can never run. (The installed pi-web-access schema
// additionally advertises `includeContent`, a wide `provider` choice and
// workflow values beyond "none"; the model sees them, the executed call never
// honors them — see the module header "Boundary semantics".)
const KNOWN_ARG_KEYS = new Set(['query', 'queries', 'provider', 'workflow', 'numResults', 'recencyFilter', 'domainFilter']);

function rejection(code: AgentErrorCode, reason: string): Extract<SearchPolicyVerdict, { ok: false }> {
  return { ok: false, code, reason };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function codePoints(value: string): number {
  return [...value].length;
}

function normalizeQueryList(value: unknown): { query: string } | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return { query: value.trim().slice(0, 1e6) };
  }
  return null;
}

/**
 * Validate one `domainFilter` entry against the same normalization
 * pi-web-access applies before building the SearXNG query (its `searxng.ts`
 * `normalizeDomain`): an optional leading `-` marks a block, and a positive
 * match must be a plausible hostname with a dotted TLD. Anything pi-web-access
 * would silently drop is rejected here so the model never believes a filter
 * applied when it did not (fail-closed). Returns the canonical lowercase
 * hostname with the optional `-` marker preserved, or null when unusable.
 */
function normalizeDomainFilterEntry(value: string): string | null {
  let input = value.trim();
  const excluded = input.startsWith('-');
  if (excluded) input = input.slice(1).trim();
  if (input.length === 0) return null;
  try {
    const parsed = input.includes('://') ? new URL(input) : new URL(`https://${input}`);
    if (parsed.username || parsed.password) return null;
    input = parsed.hostname.toLowerCase();
  } catch {
    input = (input.split('/')[0]?.split(':')[0] ?? '').toLowerCase();
  }
  input = input.replace(/^\.+|\.+$/g, '');
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(input)) return null;
  if (input.includes('..')) return null;
  return `${excluded ? '-' : ''}${input}`;
}

/**
 * Per-turn, stateful policy guard. Create one instance per accepted user turn
 * and call `evaluate` for every `web_search` tool call the runtime produces.
 */
export class SearchPolicySession {
  private searchCalls = 0;
  private toolRounds = 0;
  private combinedOutputBytes = 0;
  private lastApprovedQueries = 0;
  private approvedQueryCount = 0;
  private terminalFailure: AgentErrorCode | null = null;

  constructor(readonly limits: SearchLimits = DEFAULT_SEARCH_LIMITS, readonly searchProvider: string = SEARXNG_PROVIDER) {
    void allowedSearchProviders(searchProvider);
  }

  /**
   * Record that this turn must explicitly fail (fail-closed). The first code
   * wins so an earlier, more specific failure is never masked by a later one.
   * The policy extension and the AgentSession runtime share this session so
   * both a blocked tool call and an over-budget/transport result surface as a
   * `response.failed` on the public stream (review items #2/#4/#5).
   */
  markFailed(code: AgentErrorCode): void {
    if (this.terminalFailure === null) this.terminalFailure = code;
  }

  get failureCode(): AgentErrorCode | null {
    return this.terminalFailure;
  }

  /** Number of queries actually approved for the most recent web_search call. */
  get lastApprovedQueryCount(): number {
    return this.lastApprovedQueries;
  }

  get stats(): SearchPolicyStats {
    return {
      searchCalls: this.searchCalls,
      toolRounds: this.toolRounds,
      combinedOutputBytes: this.combinedOutputBytes,
      provider: allowedSearchProviders(this.searchProvider)[0],
      workflow: 'none',
      queryCount: this.approvedQueryCount,
    };
  }

  /** Call once per model/tool round before evaluating the tool call. */
  pushToolRound(): SearchPolicyVerdict | null {
    this.toolRounds += 1;
    if (this.toolRounds > this.limits.maxToolRounds) {
      return rejection('agent_timeout', `Tool loop exceeded ${this.limits.maxToolRounds} rounds`);
    }
    return null;
  }

  /**
   * Evaluate one raw `web_search` tool-call argument object. On success the
   * returned approved call is bound to the requested (approved) provider
   * with a clamped query list. A `provider` outside the allowlist fails
   * closed explicitly. Advertised-but-pinned knobs (`workflow`,
   * `includeContent` / `fetchContent`) and unknown keys do NOT fail the
   * call: the policy extension sanitizes them at execution (always none /
   * no content / no extra keys).
   */
  evaluate(rawArgs: unknown): SearchPolicyVerdict {
    if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return rejection('agent_invalid_request', 'web_search arguments must be an object');
    }
    const args = rawArgs as Record<string, unknown>;

    // Sanitize-at-execution, not reject-at-admission (spec 22 revision):
    // the installed pi-web-access 0.24.1 web_search schema ADVERTISES a wide
    // provider choice (values, lists, "all"), workflow values beyond
    // "none", and includeContent. A model that follows its visible schema
    // must not kill the whole turn for using an advertised-but-pinned knob:
    // the policy extension normalizes every APPROVED call to provider
    // searxng + workflow none + no content flags + no unknown keys, so the
    // provider/content boundary is enforced at execution no matter what the
    // model emits here. The terminal rejections below are genuinely
    // malformed requests (no usable query, bad knob values).

    // Responses models may fill unused optional arrays with []. Treat only
    // that empty shape as absent; malformed non-empty lists remain errors.
    let queries: string[] = [];
    const plural = Array.isArray(args.queries) && args.queries.length === 0
      ? undefined : args.queries;
    const rawQueries =
      plural ?? (args.query !== undefined ? [args.query] : undefined);
    if (Array.isArray(rawQueries)) {
      for (const item of rawQueries.slice(0, this.limits.maxQueriesPerSearch)) {
        const parsed = normalizeQueryList(item);
        if (!parsed) return rejection('agent_invalid_request', 'Each web search query must be a non-empty string');
        queries.push(parsed.query);
      }
      if (queries.length === 0) {
        return rejection('agent_invalid_request', 'web_search requires at least one non-empty query');
      }
    } else {
      const single = normalizeQueryList(rawQueries);
      if (!single) return rejection('agent_invalid_request', 'web_search requires a non-empty query');
      queries = [single.query];
    }
    // Respect the client-supplied provider (fail-closed on anything else).
    // Absent, null, or a Responses-style empty array means "no preference"
    // and defaults to the approved provider; a non-empty provider the policy
    // does not allow is an explicit rejection, never a silent rewrite.
    if (args.provider !== undefined && args.provider !== null
      && !(Array.isArray(args.provider) && args.provider.length === 0)) {
      const allowed = allowedSearchProviders(this.searchProvider);
      const requested = Array.isArray(args.provider) ? args.provider : [args.provider];
      if (!requested.every((p) => typeof p === 'string' && allowed.includes(p))) {
        return rejection(
          'agent_invalid_request',
          `web_search provider must be one of ${allowed.join(', ')} (other providers are not enabled); got ${JSON.stringify(args.provider)}`,
        );
      }
    }
    // Keep at most maxQueriesPerSearch ordered queries.
    if (queries.length > this.limits.maxQueriesPerSearch) {
      queries = queries.slice(0, this.limits.maxQueriesPerSearch);
    }
    for (const query of queries) {
      if (codePoints(query) > this.limits.maxQueryCodePoints) {
        return rejection('agent_invalid_request', `Web search query exceeds ${this.limits.maxQueryCodePoints} code points`);
      }
    }

    let maxResults = this.limits.maxResultsPerQuery;
    if (args.numResults !== undefined && args.numResults !== null) {
      const n = args.numResults;
      // pi-web-access advertises numResults 1..20; a real model may legitimately
      // ask for more than the Hub's per-query cap. Clamp down to the cap instead
      // of rejecting the whole call (mirrors query-list clamping), while still
      // failing closed on malformed values. The byte budget still guards output.
      if (
        typeof n !== 'number' ||
        !Number.isFinite(n) ||
        !Number.isInteger(n) ||
        n < 1
      ) {
        return rejection('agent_invalid_request', `numResults must be a positive integer (clamped to at most ${this.limits.maxResultsPerQuery})`);
      }
      maxResults = Math.min(n, this.limits.maxResultsPerQuery);
    }

    // Safe pi-web-access-native search scoping knobs: recencyFilter narrows by
    // freshness and domainFilter by site allow/exclude. Both only scope the
    // SearXNG request; neither changes the provider, fetches content, nor widens
    // the SSRF surface, so once validated they may pass through to the tool.
    let recencyFilter: SearchRecencyFilter | undefined;
    if (args.recencyFilter !== undefined && args.recencyFilter !== null) {
      const r = asString(args.recencyFilter);
      if (r === null || !RECENCY_FILTER_ALLOWED.has(r)) {
        return rejection('agent_invalid_request', 'recencyFilter must be one of day, week, month or year');
      }
      recencyFilter = r as SearchRecencyFilter;
    }
    let domainFilter: string[] | undefined;
    if (args.domainFilter !== undefined && args.domainFilter !== null
      && !(Array.isArray(args.domainFilter) && args.domainFilter.length === 0)) {
      if (!Array.isArray(args.domainFilter) || args.domainFilter.length === 0) {
        return rejection('agent_invalid_request', 'domainFilter must be a non-empty array of domain strings');
      }
      if (args.domainFilter.length > this.limits.maxDomainFiltersPerSearch) {
        return rejection(
          'agent_invalid_request',
          `domainFilter exceeds ${this.limits.maxDomainFiltersPerSearch} entries`,
        );
      }
      const parsed: string[] = [];
      for (const entry of args.domainFilter) {
        if (typeof entry !== 'string') {
          return rejection('agent_invalid_request', 'domainFilter entries must be valid domains (e.g. example.com or -example.com to block)');
        }
        if (codePoints(entry) > this.limits.maxDomainFilterCodePoints) {
          return rejection(
            'agent_invalid_request',
            `domainFilter entries must be valid domains of at most ${this.limits.maxDomainFilterCodePoints} code points`,
          );
        }
        const normalized = normalizeDomainFilterEntry(entry);
        if (normalized === null) {
          return rejection('agent_invalid_request', 'domainFilter entries must be valid domains (e.g. example.com or -example.com to block)');
        }
        parsed.push(normalized);
      }
      domainFilter = parsed;
    }

    // Consume the search-call budget only after the call is fully validated:
    // invalid or rejected calls must not burn the per-turn search budget.
    this.searchCalls += 1;
    if (this.searchCalls > this.limits.maxSearchCallsPerTurn) {
      this.searchCalls -= 1;
      return rejection('agent_search_failed', `Web search call budget exceeded (${this.limits.maxSearchCallsPerTurn} per turn)`);
    }

    this.lastApprovedQueries = queries.length;
    this.approvedQueryCount += queries.length;
    return { ok: true, queries, provider: allowedSearchProviders(this.searchProvider)[0], maxResults, recencyFilter, domainFilter };
  }

  /** Record combined model-facing search output; false if the budget is exceeded. */
  recordOutputBytes(bytes: number): boolean {
    this.combinedOutputBytes += bytes;
    return this.combinedOutputBytes <= this.limits.maxCombinedOutputBytes;
  }

  /** Structured metadata with no query text or result bodies. */
  describe(): SearchPolicyStats {
    return this.stats;
  }
}

export function isAgentErrorCode(value: unknown): value is AgentErrorCode {
  return typeof value === 'string' && (AGENT_ERROR_CODES as readonly string[]).includes(value);
}
