import type {
  ChartMetric,
  DailyByKeyRow,
  DailyByModelRow,
  DailyRow,
} from '../components/Chart';
import type { ModelUsageRow } from '../components/SortableTable';
import type { PerfStatsResponse } from '../components/PerfLineChart';
import type { PieMetric } from '../components/UsagePie';

/**
 * A hashed usage category (which request pipeline produced the row). Kept as
 * a plain union so both SPAs and wire scopes stay decoupled from the server
 * types.
 */
export type UsageSurface = 'llm' | 'img-gen' | 'comfyui';

/** The full page scope: which window/model/key/surface slice is loaded. */
export interface UsageScope {
  provider?: string;
  providerIsNull?: boolean;
  days: number;
  model: string;
  keyId: string;
  surface: UsageSurface;
}

/** Scope totals for the summary cards, including all-attempt request health. */
export type UsageTotals = Omit<ModelUsageRow, 'model'> & {
  /** Every logged request in the active scope, including failures. */
  totalRequests: number;
  /** Successful requests / totalRequests; null when there are no attempts. */
  successRate: number | null;
};

/**
 * One daily-ish response, normalized over the two consumer backends:
 * - the user app resolves `summary`, `byModel`, `series` and `byModelDaily`
 *   from /api/usage/daily;
 * - the admin resolves everything from /admin/api/stats/daily, using its
 *   scoped summary and reducing the by-model rows itself.
 * The template renders whichever values it is given and never refetches.
 */
export interface UsageDailyBundle {
  summary: UsageTotals;
  byModel: ModelUsageRow[];
  series: DailyRow[];
  byModelDaily: DailyByModelRow[];
  byKeyDaily?: DailyByKeyRow[] | null;
}

/** A recent-request row as served by the backend (see stats `recent()`). */
export interface UsageRecentRow {
  requestId: string;
  timestamp: number;
  apiKeyId: string | null;
  model: string;
  provider: string | null;
  publicPath: string | null;
  upstreamPath: string | null;
  endpoint: string | null;
  reasoningEffort: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number;
  status: number;
  /** True when the request used streaming. */
  stream: boolean;
  error: string | null;
  /** Read-time computed metrics, seconds / tokens-per-second (null = not derivable). */
  duration: number | null;
  ttft: number | null;
  /** Average/equivalent prefill rate (≤ engine's true prefill speed). */
  prefillTps: number | null;
  decode: number | null;
  decodeTps: number | null;
  metricsAvailable: boolean;
}

export interface UsageRecentPage {
  rows: UsageRecentRow[];
  total: number;
}

/**
 * All page data access. The two backends differ only in transport (the user
 * app authenticates with the page's bearer key, the admin with its session
 * cookie); each SPA wires its fetches into this contract and passes the
 * result in. The template never performs a fetch itself.
 *
 * Every loader is required — BOTH consumers must wire it (the user app
 * against its bearer `/api/usage/*` routes, the admin against its
 * session `/admin/api/stats/*` routes). The request-performance section
 * therefore renders on both consumers, fed by `perf`
 * (`/api/usage/perf` in the app, `/admin/api/stats/perf` in the admin).
 */
export interface UsageLoaders {
  daily(scope: UsageScope): Promise<UsageDailyBundle>;
  models(scope: UsageScope): Promise<UsageModelOption[]>;
  recent(scope: UsageScope & { limit: number; offset: number }): Promise<UsageRecentPage>;
  perf(scope: UsageScope): Promise<Omit<PerfStatsResponse, 'dates' | 'rows'> | null>;
}

export interface UsageModelOption {
  provider: string | null;
  model: string;
}

/**
 * One entry of the optional global key selector. The admin passes every API
 * key; the user app omits the selector entirely.
 */
export interface UsageKeyOption {
  id: string;
  label: string;
}

/**
 * Surface-specific template parameters: which summary cards the surface
 * needs and whether money is derivable. Card layout is the only place the
 * template branches on the surface — every other section is surface-agnostic.
 */
export interface UsageSurfaceSpec {
  id: UsageSurface;
  /** 'llm' renders the four token cards; 'simple' renders requests + secondary. */
  cardLayout: 'llm' | 'simple';
  labels: {
    requests: string;
    /** Second card of the 'simple' layout (e.g. "Images generated"). */
    secondary?: string;
    input: string;
    output: string;
    cacheRead: string;
    cost: string;
  };
  /** False for unbilled surfaces: cost cells show N/A and pickers disable cost. */
  costAvailable: boolean;
  /** Tooltip copy for the cost card's help affordance. */
  costHelp?: string;
}

/** Copy for one performance chart panel of the request-performance section. */
export interface UsagePerfPanelStrings {
  title: string;
  caption: string;
  empty: string;
  /**
   * Decode panel only: accessible label for the header's burst-sample
   * visibility switch (spec 30). Absent on the other panels.
   */
  showBurst?: string;
  /**
   * Tooltip copy for the panel header's info affordance. Present only on
   * estimated (inferred) panels: explains why the metric is inferred from
   * proxy-side stream timing instead of engine telemetry.
   */
  estimatedHelp?: string;
}

/**
 * Copy for the request-performance section. Required: both consumers
 * provide it. The section has no model selector of its own — it follows the
 * page-level selectors (range/model/key), so no per-metric model copy.
 */
export interface UsagePerfStrings {
  title: string;
  /** Panel placeholder shown while the perf fetch is in flight. */
  loading: string;
  /**
   * Section-caption addendum when the server sampled the scatter points;
   * rendered with `{shown}`/`{total}` placeholders substituted.
   */
  sampled: string;
  /** Hover line appended to burst dots in the rate panels (spec 30). */
  burstLabel: string;
  ttft: UsagePerfPanelStrings;
  prefill: UsagePerfPanelStrings;
  decode: UsagePerfPanelStrings;
  e2e: UsagePerfPanelStrings;
}

/**
 * Every piece of consumer-facing copy the template renders. The consumer
 * owns localization (the user app resolves i18n per language; the admin
 * passes English literals) — the template itself holds no strings.
 */
export interface UsageStrings {
  unknownProvider: string;
  /** Empty state for the table and the pie. */
  empty: string;
  /** Empty state for the daily chart. */
  chartEmpty: string;
  /** Placeholder for unavailable values (cost on unbilled surfaces). */
  notAvailable: string;
  /** aria-label for a summary card's help affordance. */
  cardHelp: (label: string) => string;
  filters: {
    /** Present only for consumers that render the global key selector. */
    key?: string;
    allKeys?: string;
    /** Daily chart breakdown controls are shown when the consumer supplies keys. */
    breakdown: string;
    perModel: string;
    perKey: string;
    period: string;
    model: string;
    allModels: string;
    metric: string;
    /** Label of the model-share metric picker (labeled like every other selector). */
  };
  periods: Record<1 | 7 | 14 | 30 | 90, string>;
  sections: { daily: string; byModel: string; allRequests: string };
  /**
   * Two-line subtitles under the section titles. Required: every rendered
   * section carries its caption on both consumers (missing captions on one
   * side were the historical reason these gates drifted).
   */
  sectionCaptions: { daily: string; byModel: string; perf: string };
  /** Chart/pie metric names. */
  metrics: { requests: string; requestsRate: string; input: string; output: string; cacheRead: string; cost: string };
  table: { time: string; model: string; endpoint: string; reasoning: string; status: string; stream: string; cost: string; duration: string };
  detail: {
    time: string; status: string; stream: string; duration: string;
    provider: string; model: string; endpoint: string; reasoning: string;
    in: string; out: string; cacheRead: string; cost: string;
    ttft: string; prefillTps: string; decode: string; decodeTps: string; error: string;
  };
  pager: { prev: string; next: string };
  perf: UsagePerfStrings;
}

export type { ChartMetric, PieMetric, DailyRow, DailyByModelRow, DailyByKeyRow, ModelUsageRow, PerfStatsResponse };
