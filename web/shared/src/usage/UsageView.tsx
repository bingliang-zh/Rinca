import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { usePageLoading } from '../PageLoadingContext';
import MenuItem from '@mui/material/MenuItem';
import { DailyChart, fmtNum, type ChartMetric, type DailyByKeyRow } from '../components/Chart';
import type { PerfStatsResponse } from '../components/PerfLineChart';
import { PerfScatter } from '../components/PerfScatter';
import { Pager } from '../components/Pager';
import { compare, nextSort, SortableTh, type ModelUsageRow, type SortState } from '../components/SortableTable';
import { SquareSelect } from '../components/SquareControls';
import { KnobSwitch } from '../components/KnobSwitch';
import { PIE_PALETTE, UsagePie, type PieRow } from '../components/UsagePie';
import { fmtCompact, fmtTps } from '../usageFormat';
import styles from './UsageView.module.css';
import type { UsageDailyBundle, UsageKeyOption, UsageLoaders, UsageModelOption, UsageRecentRow, UsageScope, UsageSurface, UsageSurfaceSpec, UsageStrings } from './types';

export type { UsageDailyBundle, UsageKeyOption, UsageLoaders, UsageRecentPage, UsageRecentRow, UsageScope, UsageSurface, UsageSurfaceSpec, UsageStrings, UsageTotals } from './types';

const PAGE_SIZE = 20;
/** Page scope is a fixed set of windows; kept short on purpose. */
const PERIODS = [1, 7, 14, 30, 90] as const;
/** Page metric options shared by the daily chart and the model-share pie. */
const METRIC_OPTIONS = ['cost', 'requests', 'input', 'output', 'cacheRead'] as const;
type PageMetric = (typeof METRIC_OPTIONS)[number];
type DailyBreakdown = 'model' | 'key';
const modelIdentity = (row: { model: string; provider?: string | null }) => JSON.stringify([row.provider ?? null, row.model]);
const CHART_METRIC: Record<PageMetric, ChartMetric> = {
  requests: 'requests',
  input: 'inputTokens',
  output: 'outputTokens',
  cacheRead: 'cacheReadTokens',
  cost: 'costUsd',
};

/** Dense token formatter for detail rows ('–' for missing values). */
function fmtTok(n: number | null | undefined): string {
  return n == null ? '–' : fmtCompact(n);
}
function fmtSec(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '–';
  return (n < 10 ? n.toFixed(2) : n.toFixed(1)) + 's';
}
/** Card-level cost: 2 decimals (details keep 4). */
function fmtCardCost(n: number): string {
  return '$' + (n ?? 0).toFixed(2);
}
function fmtCostDetail(n: number): string {
  return '$' + (n ?? 0).toFixed(4);
}
function fmtSuccessRate(rate: number | null): string {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : '–';
}
function successRateTone(rate: number | null): 'ok' | 'warning' | 'error' | 'none' {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 'none';
  if (rate >= 0.99) return 'ok';
  if (rate >= 0.95) return 'warning';
  return 'error';
}

function readStored(prefix: string, name: string, valid: readonly string[], fallback: string): string {
  try {
    const saved = localStorage.getItem(`${prefix}.${name}`);
    if (saved && valid.includes(saved)) return saved;
  } catch { /* storage is optional */ }
  return fallback;
}

export interface UsageViewProps {
  /** Active surface; the SPA owns the surface tabs and resolves the spec. */
  surface: UsageSurface;
  surfaceSpec: UsageSurfaceSpec;
  /** Data access wired to the consumer's backend (bearer or session). */
  loaders: UsageLoaders;
  /**
   * Optional global key selector: the admin passes every API key; the user
   * app omits it, in which case the backend scopes every call to the page's
   * own key and no selector renders. The only functional difference between
   * the two consumers lives in this prop (and the loaders contract).
   */
  keys?: UsageKeyOption[];
  /** Period selected on first render (user app: 7, admin: 30). */
  defaultDays?: number;
  strings: UsageStrings;
  /** Consumer-localized time formatters (the app localizes by language). */
  formatDateTime: (ts: number) => string;
  formatDay: (isoDate: string) => string;
  /** localStorage prefix for persisted metric choices (keeps existing keys). */
  storagePrefix: string;
}

/**
 * The shared usage page: one template both SPAs render, parameterized only
 * by the loader wiring, the optional key selector, the surface spec and the
 * consumer strings/formatters. No per-consumer feature branching below —
 * see web/shared/DESIGN.md §9.
 */
const EMPTY_SERIES: UsageDailyBundle['series'] = [];
const formatRateTick = (v: number) => `${fmtNum(v)}/s`;
const formatSecondsTick = (v: number) => (Number.isInteger(v) ? `${v}` : v.toFixed(1)) + ' s';

const PERF_PANELS = [
  { metric: 'prefill' as const, yFormat: formatRateTick },
  { metric: 'decode' as const, yFormat: formatRateTick },
  { metric: 'ttft' as const, yFormat: formatSecondsTick },
  { metric: 'e2e' as const, yFormat: formatSecondsTick },
];

export function UsageView({
  surface,
  surfaceSpec,
  loaders,
  keys,
  defaultDays = 30,
  strings: str,
  formatDateTime,
  formatDay,
  storagePrefix,
}: UsageViewProps) {
  const hasPerf = typeof loaders.perf === 'function';
  const { setLoading: setPageLoading } = usePageLoading();

  // Top selectors scope every section on the page.
  const [days, setDays] = useState<number>(() => PERIODS.includes(defaultDays as (typeof PERIODS)[number]) ? defaultDays : 30);
  const [selection, setSelection] = useState('');
  const pair: UsageModelOption | null = selection ? (() => {
    const [provider, model] = JSON.parse(selection) as [string | null, string];
    return { provider, model };
  })() : null;
  const model = pair?.model ?? '';
  const [keyId, setKeyId] = useState('');
  const [models, setModels] = useState<UsageModelOption[]>([]);
  const [bundle, setBundle] = useState<UsageDailyBundle | null>(null);
  const [perfData, setPerfData] = useState<Omit<PerfStatsResponse, 'dates' | 'rows'> | null>(null);
  // Independent of the daily-driven page loading: the supplementary perf
  // section must not block first paint (DESIGN.md loading state), so it
  // shows its own panel-level placeholder while its fetch is in flight.
  const [perfLoading, setPerfLoading] = useState<boolean>(hasPerf);
  const [recent, setRecent] = useState<UsageRecentRow[]>([]);
  const [recentTotal, setRecentTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [recentSort, setRecentSort] = useState<SortState>({ column: null, direction: null });
  // Decode panel burst-sample visibility (spec 30): off by default, so the
  // hollow no-decode-window dots stay out of the plot until asked for.
  const [showDecodeBurst, setShowDecodeBurst] = useState(false);
  // Any number of detail rows may be open at once (row-independent).
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const [pieMetric, setPieMetric] = useState<PageMetric>(() =>
    readStored(storagePrefix, 'pie-metric', METRIC_OPTIONS as unknown as string[], 'cost') as PageMetric);
  const [dailyMetric, setDailyMetric] = useState<PageMetric>(() =>
    readStored(storagePrefix, 'daily-metric', METRIC_OPTIONS as unknown as string[], 'requests') as PageMetric);
  const [dailyBreakdown, setDailyBreakdown] = useState<DailyBreakdown>(() =>
    readStored(storagePrefix, 'daily-breakdown', ['model', 'key'], 'model') as DailyBreakdown);

  useEffect(() => {
    try { localStorage.setItem(`${storagePrefix}.pie-metric`, pieMetric); } catch { /* ignore */ }
  }, [storagePrefix, pieMetric]);
  useEffect(() => {
    try { localStorage.setItem(`${storagePrefix}.daily-metric`, dailyMetric); } catch { /* ignore */ }
  }, [storagePrefix, dailyMetric]);
  useEffect(() => {
    try { localStorage.setItem(`${storagePrefix}.daily-breakdown`, dailyBreakdown); } catch { /* ignore */ }
  }, [storagePrefix, dailyBreakdown]);

  const scope: UsageScope = { days, model, keyId, surface, ...(pair ? pair.provider === null ? { providerIsNull: true } : { provider: pair.provider } : {}) };
  const scopeKey = JSON.stringify([days, selection, keyId, surface]);
  const modelLabel = useCallback((identity: string): string => {
    const [provider, id] = JSON.parse(identity) as [string | null, string];
    return `${provider ?? str.unknownProvider} / ${id}`;
  }, [str.unknownProvider]);

  // Scope change: back to the first page, close details.
  useEffect(() => {
    setPage(0);
    setExpandedIds(new Set());
  }, [scopeKey]);

  // Model list for the dropdown (scoped by period + surface only).
  useEffect(() => {
    let cancelled = false;
    loaders.models({ days, model: '', keyId, surface })
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        setSelection((cur) => (cur && !list.some((item) => modelIdentity(item) === cur) ? '' : cur));
      })
      .catch(() => { /* keep whatever the model list had */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loaders are stable per page
  }, [days, surface, keyId]);

  // Scoped bundle (cards, daily chart, pie, perf).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setBundle(null);
    setPerfData(null);

    // The daily bundle is the first-paint data. Performance charts are
    // supplementary and can be considerably more expensive on a large
    // request log, so do not make the whole usage page wait for them.
    void loaders.daily(scope)
      .then((dailyResult) => {
        if (cancelled) return;
        setBundle(dailyResult);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setBundle(null);
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });

    if (hasPerf) {
      setPerfLoading(true);
      void loaders.perf!(scope)
        .then((perfResult) => {
          if (cancelled) return;
          setPerfData(perfResult ?? null);
          setPerfLoading(false);
        })
        .catch((e: unknown) => {
          if (cancelled) return;
          // A slow/failed supplementary chart must not hide the usable
          // summary, daily chart, or request list.
          setPerfData(null);
          setPerfLoading(false);
          setError(e instanceof Error ? e.message : String(e));
        });
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope fields below are the identity
  }, [days, selection, keyId, surface]);

  // Request page.
  useEffect(() => {
    let cancelled = false;
    loaders.recent({ ...scope, limit: PAGE_SIZE, offset: page * PAGE_SIZE })
      .then((r) => {
        if (cancelled) return;
        setRecent(r.rows);
        setRecentTotal(r.total);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setRecent([]);
        setRecentTotal(0);
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope fields below are the identity
  }, [days, selection, keyId, surface, page]);


  // Unpriced surfaces cannot chart cost. The *persisted* choice is kept
  // untouched; only the effective metric (select display + pie) falls back
  // to requests while on an unpriced surface, so switching back restores it.
  const isUnpriced = !surfaceSpec.costAvailable;
  const effectivePieMetric: PageMetric = isUnpriced && pieMetric === 'cost' ? 'requests' : pieMetric;
  const effectiveDailyMetric: PageMetric = isUnpriced && dailyMetric === 'cost' ? 'requests' : dailyMetric;

  const sum = bundle?.summary ?? null;
  const byModel = useMemo<ModelUsageRow[]>(() => (bundle?.byModel ?? []).map((row) => ({ ...row, model: modelIdentity(row) })), [bundle]);
  const byModelDaily = useMemo(() => (bundle?.byModelDaily ?? []).map((row) => ({ ...row, model: modelIdentity(row) })), [bundle]);
  const byKeyDaily = useMemo<DailyByKeyRow[] | null>(() => {
    if (!bundle) return null;
    return bundle.byKeyDaily ?? null;
  }, [bundle]);
  const canBreakDownByKey = keys !== undefined;
  const effectiveDailyBreakdown: DailyBreakdown = canBreakDownByKey && dailyBreakdown === 'key' ? 'key' : 'model';
  const dailyByModel = effectiveDailyBreakdown === 'model' ? byModelDaily : null;
  const dailyByKey = effectiveDailyBreakdown === 'key' ? byKeyDaily : null;

  // Stable model→color map shared by the stacked daily bars, the by-model
  // pie and the perf lines, ranked by request count within the current scope
  // so colors stay stable regardless of which chart metric is selected.
  const modelColor = useMemo(() => {
    const ranked = [...byModel].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model));
    const map = new Map<string, string>();
    ranked.forEach((r, i) => map.set(r.model, PIE_PALETTE[i % PIE_PALETTE.length]));
    return map;
  }, [byModel]);
  const colorFor = useMemo(
    () => (model: string): string => modelColor.get(model) ?? PIE_PALETTE[0],
    [modelColor],
  );

  const pageCount = Math.max(1, Math.ceil(recentTotal / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);

  const sortedRecent = useMemo(() => {
    if (!recentSort.column || !recentSort.direction) return recent;
    const dir = recentSort.direction;
    const col = recentSort.column;
    return [...recent].sort((a, b) => {
      let av: unknown, bv: unknown;
      switch (col) {
        case 'timestamp': av = a.timestamp; bv = b.timestamp; break;
        case 'endpoint': av = a.endpoint ?? a.publicPath ?? ''; bv = b.endpoint ?? b.publicPath ?? ''; break;
        case 'model': av = a.model; bv = b.model; break;
        case 'reasoningEffort': av = a.reasoningEffort ?? ''; bv = b.reasoningEffort ?? ''; break;
        case 'status': av = a.status; bv = b.status; break;
        case 'stream': av = a.stream ? 1 : 0; bv = b.stream ? 1 : 0; break;
        case 'costUsd': av = a.costUsd; bv = b.costUsd; break;
        case 'duration': av = a.duration; bv = b.duration; break;
        default: av = 0; bv = 0;
      }
      return compare(av, bv, dir);
    });
  }, [recent, recentSort]);

  // Title-bar loading indicator: each SPA's title bar renders the standard
  // spinner from the global page-loading context (DESIGN.md section 8,
  // loading state) — the page body never reflows for loading.
  useEffect(() => { setPageLoading(loading); }, [loading, setPageLoading]);
  useEffect(() => () => { setPageLoading(false); }, [setPageLoading]);

  // The request-performance section has no model selector of its own: it
  // inherits the page-level range/model/key scope (the perf loader is called
  // with the same scope and refetched on any selector change).
  const perf = str.perf;
  const perfPoints = useMemo(() => (perfData?.points ?? []).map((row) => ({ ...row, model: modelIdentity(row) })), [perfData]);
  const visiblePerfModels = useMemo(() => {
    const visiblePerfModels = [...new Set(perfPoints.map((row) => row.model))].sort();
    return visiblePerfModels;
  }, [perfPoints]);
  const keyLabel = useCallback((id: string | null): string => {
    if (!id) return '–';
    const key = (keys ?? []).find((item) => item.id === id);
    return key ? key.label : id.slice(0, 8);
  }, [keys]);
  const pieTip = useCallback((row: PieRow) => [
    modelLabel(row.model),
    `${str.metrics.requests}: ${row.requests}`,
    `${str.metrics.input}: ${fmtCompact(row.inputTokens)}`,
    `${str.metrics.output}: ${fmtCompact(row.outputTokens)}`,
    `${str.metrics.cacheRead}: ${fmtCompact(row.cacheReadTokens)}`,
    `${str.metrics.cost}: ${fmtCostDetail(row.costUsd)}`,
  ], [modelLabel, str.metrics]);
  const spec = surfaceSpec;
  const cards: { label: string; value: string; accent?: boolean; help?: string; successRate?: number | null }[] = [];
  if (sum) {
    if (spec.cardLayout === 'llm') {
      cards.push(
        { label: str.metrics.requestsRate, value: fmtCompact(sum.totalRequests), successRate: sum.successRate },
        { label: spec.labels.input, value: fmtCompact(sum.inputTokens) },
        { label: spec.labels.output, value: fmtCompact(sum.outputTokens) },
        { label: spec.labels.cacheRead, value: fmtCompact(sum.cacheReadTokens) },
      );
    } else {
      cards.push(
        { label: str.metrics.requestsRate, value: fmtCompact(sum.totalRequests), successRate: sum.successRate },
        { label: spec.labels.secondary ?? str.metrics.output, value: fmtCompact(sum.outputTokens) },
      );
    }
    cards.push({
      label: spec.labels.cost,
      value: surfaceSpec.costAvailable ? fmtCardCost(sum.costUsd) : str.notAvailable,
      accent: true,
      help: surfaceSpec.costHelp,
    });
  }

  // Section caption gains a sampling note only when the server thinned the
  // point set (spec 30); the copy owns the placeholder substitution.
  const sampledNote = perfData?.sampled
    ? str.perf.sampled
        .replaceAll('{shown}', perfData.points.length.toLocaleString('en-US'))
        .replaceAll('{total}', perfData.total.toLocaleString('en-US'))
    : null;
  const perfCaption = sampledNote ? `${str.sectionCaptions.perf} ${sampledNote}` : str.sectionCaptions.perf;

  return (
    <div className={styles.root}>
    <div className="usage">
      {error && <div className="error-box">{error}</div>}
      <div className="usage-filters">
        {keys && (
          <div className="usage-filter">
            <span className="usage-filter-label">{str.filters.key}</span>
            <SquareSelect className="usage-filter-key" value={keyId === '' ? 'all' : keyId} onChange={(v) => setKeyId(v === 'all' ? '' : v)}>
              <MenuItem value="all">{str.filters.allKeys}</MenuItem>
              {keys.map((k) => (
                <MenuItem key={k.id} value={k.id}>{k.label}</MenuItem>
              ))}
            </SquareSelect>
          </div>
        )}
        <div className="usage-filter">
          <span className="usage-filter-label">{str.filters.period}</span>
          <SquareSelect className="usage-filter-period" value={String(days)} onChange={(v) => setDays(Number(v))}>
            {PERIODS.map((p) => (
              <MenuItem key={p} value={String(p)}>{str.periods[p]}</MenuItem>
            ))}
          </SquareSelect>
        </div>
        <div className="usage-filter">
          <span className="usage-filter-label">{str.filters.model}</span>
          <SquareSelect className="usage-filter-model" value={selection || 'all'} onChange={(v) => setSelection(v === 'all' ? '' : v)}>
            <MenuItem value="all">{str.filters.allModels}</MenuItem>
            {models.map((m) => (
              <MenuItem key={modelIdentity(m)} value={modelIdentity(m)}>{modelLabel(modelIdentity(m))}</MenuItem>
            ))}
          </SquareSelect>
        </div>
      </div>

      {sum && (
        <div className="usage-cards">
          {cards.map((c) => (
            <Card
              key={c.label}
              label={c.label}
              value={c.value}
              accent={c.accent}
              help={c.help}
              successRate={c.successRate}
              cardHelp={str.cardHelp}
            />
          ))}
        </div>
      )}

      <div className="usage-sections">
        <section className="usage-panel">
          <div className="usage-panel-head">
            <header className="usage-section-header">
              <div className="usage-section-title">
                <h2>{str.sections.daily}</h2>
                <p className="usage-section-caption" data-tooltip={str.sectionCaptions.daily}>{str.sectionCaptions.daily}</p>
              </div>
              <div className="usage-section-actions">
              {canBreakDownByKey && (
                <div className="usage-filter">
                  <span className="usage-filter-label">{str.filters.breakdown}</span>
                  <SquareSelect className="usage-daily-breakdown" value={effectiveDailyBreakdown} onChange={(v) => setDailyBreakdown(v as DailyBreakdown)}>
                    <MenuItem value="model">{str.filters.perModel}</MenuItem>
                    <MenuItem value="key">{str.filters.perKey}</MenuItem>
                  </SquareSelect>
                </div>
              )}
              <div className="usage-filter">
                <span className="usage-filter-label">{str.filters.metric}</span>
                <SquareSelect className="usage-daily-metric" value={effectiveDailyMetric} onChange={(v) => setDailyMetric(v as PageMetric)}>
                  {METRIC_OPTIONS.map((m) => (
                    <MenuItem key={m} value={m} disabled={m === 'cost' && isUnpriced}>{str.metrics[m]}</MenuItem>
                  ))}
                </SquareSelect>
                </div>
              </div>
            </header>
          </div>
          <div className="usage-panel-body">
          <DailyChart
            series={bundle?.series ?? EMPTY_SERIES}
            byModel={dailyByModel && dailyByModel.length > 0 ? dailyByModel : null}
            byKey={dailyByKey && dailyByKey.length > 0 ? dailyByKey : null}
            metric={CHART_METRIC[effectiveDailyMetric]}
            modelLabel={modelLabel}
            modelColor={colorFor}
            keyLabel={keyLabel}
            dateLabel={formatDay}
            emptyLabel={str.chartEmpty}
          />
          </div>
        </section>
        <section className="usage-panel">
          <div className="usage-panel-head">
            <header className="usage-section-header">
              <div className="usage-section-title">
                <h2>{str.sections.byModel}</h2>
                <p className="usage-section-caption" data-tooltip={str.sectionCaptions.byModel}>{str.sectionCaptions.byModel}</p>
              </div>
              <div className="usage-section-actions">
              <div className="usage-filter">
                <span className="usage-filter-label">{str.filters.metric}</span>
                <SquareSelect className={styles.pieMetric} value={effectivePieMetric} onChange={(v) => setPieMetric(v as PageMetric)}>
                  {METRIC_OPTIONS.map((m) => (
                    <MenuItem key={m} value={m} disabled={m === 'cost' && isUnpriced}>{str.metrics[m]}</MenuItem>
                  ))}
                </SquareSelect>
              </div>
              </div>
            </header>
          </div>
          <div className="usage-panel-body">
          <div className={styles.pieBox}>
            <UsagePie
              rows={byModel}
              modelLabel={modelLabel}
              metric={effectivePieMetric}
              colorFor={colorFor}
              showZeroSlices={effectivePieMetric === 'cost'}
              emptyLabel={str.empty}
              ariaLabel={str.sections.byModel}
              tip={pieTip}
            />
          </div>
          </div>
        </section>
      </div>

      {hasPerf && perf && (
        <>
          <header className="usage-block-header">
            <h2>{perf.title}</h2>
            <p className="usage-section-caption" data-tooltip={perfCaption}>{perfCaption}</p>
          </header>
          <div className="usage-perf-grid">
            {PERF_PANELS.map(({ metric, yFormat }) => {
              const meta = perf[metric];
              return (
              <section className="usage-perf-panel" key={metric}>
                <header className="usage-panel-header">
                  <h3>
                    <span>{meta.title}</span>
                    {meta.estimatedHelp && (
                      <span className="usage-card-help-wrap">
                        <button type="button" className="usage-card-help" aria-label={str.cardHelp(meta.title)}>?</button>
                        <span className="usage-card-help-tooltip" role="tooltip">{meta.estimatedHelp}</span>
                      </span>
                    )}
                    {metric === 'decode' && meta.showBurst && (
                      // Far right of the title row: toggling re-derives the
                      // scatter's y scale from the shown points.
                      <KnobSwitch
                        className="usage-panel-burst-switch"
                        label={meta.showBurst}
                        title={meta.showBurst}
                        checked={showDecodeBurst}
                        onToggle={setShowDecodeBurst}
                        checkedSide="right"
                        icon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>}
                        checkedIcon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>}
                      />
                    )}
                  </h3>
                  <p className="usage-section-caption">{meta.caption}</p>
                </header>
                {/* One dot per request — raw values on a continuous time
                    axis; the daily cell summaries are NOT rendered here. */}
                <PerfScatter
                  fromMs={perfData?.fromMs ?? 0}
                  toMs={perfData?.toMs ?? 0}
                  points={perfPoints}
                  models={visiblePerfModels}
                  modelLabel={modelLabel}
                  metric={metric}
                  colorFor={colorFor}
                  yFormat={yFormat}
                  timeLabel={formatDateTime}
                  emptyLabel={meta.empty}
                  loading={perfLoading}
                  loadingLabel={str.perf.loading}
                  burstLabel={str.perf.burstLabel}
                  showBurst={metric !== 'decode' || showDecodeBurst}
                  ariaLabel={`${meta.title} per request and model`}
                />
              </section>
              );
            })}
          </div>
        </>
      )}

      <section className="usage-panel">
        <div className="usage-panel-head">
          <header className="usage-section-header">
            <h2>{str.sections.allRequests}</h2>
          </header>
        </div>
        <div className="usage-panel-body">
        <div className="usage-table-wrap">
          <table className="usage-table usage-recent">
            <thead>
              <tr>
                <SortableTh column="timestamp"       label={str.table.time}     sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="model"           label={str.table.model}    sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="endpoint"        label={str.table.endpoint} sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="reasoningEffort" label={str.table.reasoning} sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="status"          label={str.table.status}   sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="stream"          label={str.table.stream}   sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="costUsd"         label={str.table.cost}     sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
                <SortableTh column="duration"        label={str.table.duration} sort={recentSort} onSort={(c) => setRecentSort((p) => nextSort(p, c))} />
              </tr>
            </thead>
            <tbody>
              {recent.length === 0 && (
                <tr><td colSpan={8} style={{ textAlign: 'center', color: 'var(--muted)', padding: '20px' }}>{str.empty}</td></tr>
              )}
              {sortedRecent.map((r) => {
                const expanded = expandedIds.has(r.requestId);
                return (
                  <Fragment key={r.requestId}>
                    <tr
                      className={r.status >= 400 ? 'usage-row-err' : ''}
                      tabIndex={0}
                      aria-expanded={expanded}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setExpandedIds((prev) => {
                            if (!prev.has(r.requestId)) return prev;
                            const next = new Set(prev);
                            next.delete(r.requestId);
                            return next;
                          });
                          return;
                        }
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleExpanded(r.requestId);
                        }
                      }}
                      onClick={() => toggleExpanded(r.requestId)}
                    >
                      <td>
                        <span className={`usage-row-caret${expanded ? ' open' : ''}`} aria-hidden="true" />
                        <time dateTime={new Date(r.timestamp).toISOString()}>
                          {formatDateTime(r.timestamp)}
                        </time>
                      </td>
                      <td>{r.model}</td>
                      <td>{r.endpoint ?? r.publicPath ?? '-'}</td>
                      <td>{r.reasoningEffort ?? '-'}</td>
                      <td>{r.status}</td>
                      <td className="usage-cell-stream">{String(r.stream)}</td>
                      <td>{surfaceSpec.costAvailable ? fmtCardCost(r.costUsd) : str.notAvailable}</td>
                      <td>{fmtSec(r.duration)}</td>
                    </tr>
                    {expanded && (
                      <tr className="usage-detail-tr">
                        <td colSpan={8}>
                          <div className="usage-detail">
                            <div className="usage-detail-group">
                              <DetailItem label={str.detail.time} value={formatDateTime(r.timestamp)} />
                              <DetailItem label={str.detail.status} value={String(r.status)} />
                              <DetailItem label={str.detail.stream} value={String(r.stream)} />
                              <DetailItem label={str.detail.duration} value={fmtSec(r.duration)} />
                            </div>
                            <div className="usage-detail-group">
                              <DetailItem label={str.detail.provider} value={r.provider ?? '–'} />
                              <DetailItem label={str.detail.model} value={r.model} />
                              <DetailItem label={str.detail.endpoint} value={r.endpoint ?? r.publicPath ?? '–'} />
                              <DetailItem label={str.detail.reasoning} value={r.reasoningEffort ?? '–'} />
                            </div>
                            <div className="usage-detail-group">
                              <DetailItem label={str.detail.in} value={fmtTok(r.inputTokens)} />
                              <DetailItem label={str.detail.out} value={fmtTok(r.outputTokens)} />
                              <DetailItem label={str.detail.cacheRead} value={fmtTok(r.cacheReadTokens)} />
                              <DetailItem label={str.detail.cost} value={surfaceSpec.costAvailable ? fmtCostDetail(r.costUsd) : str.notAvailable} />
                            </div>
                            <div className="usage-detail-group">
                              <DetailItem label={str.detail.ttft} value={fmtSec(r.ttft)} />
                              <DetailItem label={str.detail.prefillTps} value={fmtTps(r.prefillTps)} />
                              <DetailItem label={str.detail.decode} value={fmtSec(r.decode)} />
                              <DetailItem label={str.detail.decodeTps} value={fmtTps(r.decodeTps)} />
                            </div>
                            {r.error && (
                              <div className="usage-detail-group">
                                <DetailItem label={str.detail.error} value={r.error} />
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <Pager
          current={current}
          pageCount={pageCount}
          onGo={setPage}
          prevLabel={str.pager.prev}
          nextLabel={str.pager.next}
        />
        </div>
      </section>
    </div>
    </div>
  );
}

function Card({
  label,
  value,
  accent,
  help,
  successRate,
  cardHelp,
}: {
  label: string;
  value: string;
  accent?: boolean;
  help?: string;
  successRate?: number | null;
  cardHelp: (label: string) => string;
}) {
  const hasSuccessRate = successRate !== undefined;
  return (
    <div className={`usage-card${accent ? ' accent' : ''}`}>
      <div className="usage-card-label">
        <span className="label">{label}</span>
        {help && (
          <span className="usage-card-help-wrap">
            <button type="button" className="usage-card-help" aria-label={cardHelp(label)}>?</button>
            <span className="usage-card-help-tooltip" role="tooltip">{help}</span>
          </span>
        )}
      </div>
      <div className={`value${hasSuccessRate ? ' usage-card-value-inline' : ''}`}>
        <span>{value}</span>
        {hasSuccessRate && (
          <>
            <span className="usage-card-success-separator">{' / '}</span>
            <span className={`usage-card-success-inline usage-card-success-${successRateTone(successRate ?? null)}`}>
              {fmtSuccessRate(successRate ?? null)}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function DetailItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="usage-detail-item">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}
