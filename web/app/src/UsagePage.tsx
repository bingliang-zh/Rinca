import { useMemo } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  PageBody,
  SquareTabs,
  UsageView,
  type DailyByModelRow,
  type DailyRow,
  type ModelUsageRow,
  type PerfStatsResponse,
  type UsageLoaders,
  type UsageModelOption,
  type UsageRecentRow,
  type UsageSurface,
  type UsageSurfaceSpec,
  type UsageTotals,
} from '@hub/shared';
import { formatBrowserLocalDateTime, formatBrowserLocalShortDate } from './i18n/dateTime';
import { useLang, useT } from './i18n/i18n';
import { authHeaders } from './api';

/** Surfaces the user app renders as tabs (the page template is shared). */
export const USAGE_SURFACES: UsageSurface[] = ['llm', 'img-gen', 'comfyui'];

function q(params: Record<string, string | number | boolean | undefined>): string {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '' && v !== false) usp.set(k, v === true ? '1' : String(v));
  }
  return usp.toString();
}

async function fetchJson<T>(token: string, url: string): Promise<T> {
  const r = await fetch(url, { headers: authHeaders(token) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

/**
 * Backend wiring for the shared usage template: the user app authenticates
 * with the page's own bearer key, so every call is scoped to that key by
 * the server and no key selector is offered. All four loaders map onto this
 * key's `/api/usage/*` contract (including `perf`).
 */
function appLoaders(token: string): UsageLoaders {
  return {
    perf: (scope) =>
      fetchJson<Omit<PerfStatsResponse, 'dates' | 'rows'>>(
        token, `/api/usage/perf?view=points&${q({ days: scope.days, model: scope.model, provider: scope.provider, providerIsNull: scope.providerIsNull, surface: scope.surface })}`),
    daily: async (scope) => {
      const dailyRes = await fetchJson<{
        summary: UsageTotals;
        byModel: ModelUsageRow[];
        days: number;
        series: DailyRow[];
        byModelDaily: DailyByModelRow[];
      }>(token, `/api/usage/daily?${q({ days: scope.days, model: scope.model, provider: scope.provider, providerIsNull: scope.providerIsNull, surface: scope.surface })}`);
      return {
        summary: dailyRes.summary,
        byModel: dailyRes.byModel,
        series: dailyRes.series,
        byModelDaily: dailyRes.byModelDaily,
        byKeyDaily: null,
      };
    },
    models: (scope) =>
      fetchJson<{ providerModels: UsageModelOption[] }>(token, `/api/usage/models?${q({ days: scope.days, surface: scope.surface })}`)
        .then((r) => r.providerModels),
    recent: (scope) =>
      fetchJson<{ rows: UsageRecentRow[]; total: number }>(
        token, `/api/usage/recent?${q({ days: scope.days, model: scope.model, provider: scope.provider, providerIsNull: scope.providerIsNull, surface: scope.surface, limit: scope.limit, offset: scope.offset })}`)
        .then((r) => ({ rows: r.rows, total: r.total })),
  };
}

/** Per-surface template parameters; the shared template renders what it gets. */
function usageSurfaceSpecs(t: (key: string) => string): Record<UsageSurface, UsageSurfaceSpec> {
  const base = {
    input: t('usage.cards.inputTokens'),
    output: t('usage.cards.outputTokens'),
    cacheRead: t('usage.cards.cacheRead'),
    cost: t('usage.cards.estCost'),
  };
  return {
    llm: {
      id: 'llm',
      cardLayout: 'llm',
      costAvailable: true,
      costHelp: t('usage.pricing.llm'),
      labels: { requests: t('usage.cards.requests'), ...base },
    },
    'img-gen': {
      id: 'img-gen',
      cardLayout: 'simple',
      costAvailable: true,
      costHelp: t('usage.pricing.img-gen'),
      labels: {
        requests: t('usage.cards.img-gen.requests'),
        secondary: t('usage.cards.img-gen.secondary'),
        ...base,
      },
    },
    comfyui: {
      id: 'comfyui',
      cardLayout: 'simple',
      costAvailable: false,
      costHelp: t('usage.pricing.comfyui'),
      labels: {
        requests: t('usage.cards.comfyui.requests'),
        secondary: t('usage.cards.comfyui.secondary'),
        ...base,
      },
    },
  };
}

export function UsagePage({ token }: { token: string }) {
  const t = useT();
  const { lang } = useLang();
  const navigate = useNavigate();
  // The surface tab lives in the URL so history and reloads keep it.
  const active = useLocation().pathname.split('/').pop() ?? '';
  const surface = USAGE_SURFACES.includes(active as UsageSurface)
    ? active as UsageSurface : null;

  const specs = useMemo(() => usageSurfaceSpecs(t), [t]);
  const strings = useMemo(() => ({
    unknownProvider: t('usage.unknownProvider'),
    empty: t('usage.empty'),
    chartEmpty: t('usage.chartEmpty'),
    notAvailable: t('usage.cards.notAvailable'),
    cardHelp: (label: string) => t('usage.cardHelp', { label }),
    filters: {
      period: t('usage.filters.period'),
      model: t('usage.filters.model'),
      allModels: t('usage.filters.allModels'),
      metric: t('usage.filters.metric'),
      breakdown: t('usage.filters.breakdown'),
      perModel: t('usage.filters.perModel'),
      perKey: t('usage.filters.perKey'),
    },
    periods: {
      1: t('usage.range.1'),
      7: t('usage.range.7'),
      14: t('usage.range.14'),
      30: t('usage.range.30'),
      90: t('usage.range.90'),
    },
    sections: {
      daily: t('usage.section.daily'),
      byModel: t('usage.section.byModel'),
      allRequests: t('usage.section.allRequests'),
    },
    sectionCaptions: {
      daily: t('usage.caption.daily'),
      byModel: t('usage.caption.byModel'),
      perf: t('usage.caption.perf'),
    },
    metrics: {
      requests: t('usage.pie.requests'),
      requestsRate: t('usage.cards.requestsRate'),
      input: t('usage.pie.input'),
      output: t('usage.pie.output'),
      cacheRead: t('usage.pie.cacheRead'),
      cost: t('usage.pie.cost'),
    },
    table: {
      time: t('usage.col.time'),
      model: t('usage.col.model'),
      endpoint: t('usage.col.endpoint'),
      reasoning: t('usage.col.reasoning'),
      status: t('usage.col.status'),
      stream: t('usage.col.stream'),
      cost: t('usage.col.cost'),
      duration: t('usage.col.duration'),
    },
    detail: {
      time: t('usage.col.time'),
      status: t('usage.col.status'),
      stream: t('usage.col.stream'),
      duration: t('usage.col.duration'),
      provider: t('usage.col.provider'),
      model: t('usage.col.model'),
      endpoint: t('usage.col.endpoint'),
      reasoning: t('usage.col.reasoning'),
      in: t('usage.col.in'),
      out: t('usage.col.out'),
      cacheRead: t('usage.col.cacheRead'),
      cost: t('usage.col.cost'),
      ttft: t('usage.pop.ttft'),
      prefillTps: t('usage.pop.prefillTps'),
      decode: t('usage.pop.decode'),
      decodeTps: t('usage.pop.decodeTps'),
      error: t('usage.detail.error'),
    },
    pager: { prev: t('usage.pager.prev'), next: t('usage.pager.next') },
    perf: {
      title: t('usage.perf.title'),
      loading: t('usage.perf.loading'),
      sampled: t('usage.perf.sampled'),
      burstLabel: t('usage.perf.burstLabel'),
      ttft: { title: t('usage.perf.ttft.title'), caption: t('usage.perf.ttft.caption'), empty: t('usage.perf.ttft.empty') },
      prefill: {
        title: t('usage.perf.prefill.title'),
        caption: t('usage.perf.prefill.caption'),
        empty: t('usage.perf.prefill.empty'),
        estimatedHelp: t('usage.perf.prefill.estimatedHelp'),
      },
      decode: {
        title: t('usage.perf.decode.title'),
        caption: t('usage.perf.decode.caption'),
        empty: t('usage.perf.decode.empty'),
        estimatedHelp: t('usage.perf.decode.estimatedHelp'),
        showBurst: t('usage.perf.decode.showBurst'),
      },
      e2e: { title: t('usage.perf.e2e.title'), caption: t('usage.perf.e2e.caption'), empty: t('usage.perf.e2e.empty') },
    },
  }), [t]);
  const loaders = useMemo(() => appLoaders(token), [token]);

  if (!surface) return <Navigate to="/usage/llm" replace />;

  return (
    <>
      <SquareTabs
        idPrefix="usage"
        tabs={USAGE_SURFACES.map((item) => ({ value: item, label: t(`usage.tab.${item}`) }))}
        value={surface}
        onChange={(next) => navigate(`/usage/${next}`)}
        ariaLabel={t('usage.tabs.label')}
      />

      <PageBody isDocument={false}>
        <UsageView
          surface={surface}
          surfaceSpec={specs[surface]}
          loaders={loaders}
          strings={strings}
          formatDateTime={(ts) => formatBrowserLocalDateTime(ts, lang, { hour12: false })}
          formatDay={(iso) => formatBrowserLocalShortDate(new Date(`${iso}T00:00:00`), lang)}
          storagePrefix="ai-proxy-hub.usage"
          defaultDays={7}
        />
      </PageBody>
    </>
  );
}
