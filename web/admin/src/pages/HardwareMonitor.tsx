import { Box, SvgIcon, ToggleButton, ToggleButtonGroup } from '@mui/material';
import adminUI from '../adminUI.module.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  PageBody,
  ChartTipLayer,
  SquareTabs,
  formatLocalDateTime24,
  useChartTip,
} from '@hub/shared';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
} from '@hub/shared';
import {
  api,
  watchEngineEnrollments,
  type EngineEnrollmentsSnapshot,
  type HardwareCurrentTarget,
  type HardwareControlStatus,
  type HardwareHistoryPoint,
  type HardwareHistorySeries,
  type HardwareMetricsResponse,
  type HardwareSeriesMode,
  type HardwareStatusResponse,
  type HardwareSummary,
  type HardwareTopologyResponse,
} from '../api';
import { HARDWARE_REFRESH_NOW_EVENT, announceHardwareRefresh } from '../hwRefreshDisc';
import {
  MemoryPools,
  PieGauge,
  TemperatureBar,
  type MemoryPoolStats,
} from '../hardwareVisuals';

import { InferenceDeviceCard } from '../components/InferenceDeviceCard';
import { EngineEnrollDialog, type EngineEnrollmentRow } from '../components/EngineEnrollDialog';
import deviceStyles from '../components/InferenceDeviceCard.module.css';
import { ServiceControls } from '../components/ServiceControlPanel';
import { DndContext, closestCenter } from '@dnd-kit/core';
import { SortableContext, rectSortingStrategy, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { SortableTarget, useTargetOrder } from './HardwareSort';
import styles from './HardwareMonitor.module.css';

type HardwareView = 'realtime' | 'history';
type HardwareRange = '15m' | '1h' | '6h' | '24h' | '7d';

export const HARDWARE_RANGES: ReadonlyArray<{
  id: HardwareRange;
  label: string;
  durationMs: number;
}> = [
  { id: '15m', label: 'Last 15 minutes', durationMs: 15 * 60 * 1_000 },
  { id: '1h', label: 'Last hour', durationMs: 60 * 60 * 1_000 },
  { id: '6h', label: 'Last 6 hours', durationMs: 6 * 60 * 60 * 1_000 },
  { id: '24h', label: 'Last 24 hours', durationMs: 24 * 60 * 60 * 1_000 },
  { id: '7d', label: 'Last 7 days', durationMs: 7 * 24 * 60 * 60 * 1_000 },
];

/** Shared Realtime cadence for telemetry and hardware control snapshots. */
const REALTIME_POLL_MS = 5_000;

export interface HardwareSelectors {
  view: HardwareView;
  scope: string;
  series: HardwareSeriesMode;
  range: HardwareRange;
}

const DEFAULT_SELECTORS: HardwareSelectors = {
  view: 'realtime',
  scope: 'fleet',
  series: 'summary-and-targets',
  range: '24h',
};

export function eligibleHardwareEndpoints(
  topology: HardwareTopologyResponse,
): HardwareTopologyResponse['endpoints'] {
  return topology.endpoints.filter((endpoint) => endpoint.enabled && endpoint.targetIds.length > 0);
}


const SERIES_COLORS = ['#ec4b8a', '#57b9ff', '#58c995', '#e5ad4c', '#a98cff', '#ef756c'];

export function historyWindow(range: HardwareRange, now: number): { from: number; to: number } {
  const duration = HARDWARE_RANGES.find((candidate) => candidate.id === range)?.durationMs
    ?? HARDWARE_RANGES[3].durationMs;
  return { from: now - duration, to: now };
}

export function canonicalHardwareSelectors(
  searchParams: URLSearchParams,
  topology: HardwareTopologyResponse,
  pathView?: HardwareView,
): HardwareSelectors {
  const view = searchParams.get('view');
  const series = searchParams.get('series');
  const range = searchParams.get('range');
  const validScopes = new Set([
    'fleet',
    ...topology.groups.map((group) => `group:${group.id}`),
    ...topology.targets.map((target) => `target:${target.id}`),
    ...eligibleHardwareEndpoints(topology).map((endpoint) => `endpoint:${endpoint.id}`),
  ]);
  const scope = searchParams.get('scope');
  return {
    view: pathView ?? (view === 'history' || view === 'realtime' ? view : DEFAULT_SELECTORS.view),
    scope: scope && validScopes.has(scope) ? scope : DEFAULT_SELECTORS.scope,
    series: series === 'summary' || series === 'targets' || series === 'summary-and-targets'
      ? series
      : DEFAULT_SELECTORS.series,
    range: HARDWARE_RANGES.some((candidate) => candidate.id === range)
      ? range as HardwareRange
      : DEFAULT_SELECTORS.range,
  };
}

function paramsFor(selectors: HardwareSelectors): URLSearchParams {
  return new URLSearchParams({
    scope: selectors.scope,
    series: selectors.series,
    range: selectors.range,
  });
}

const numberFormatters = new Map<number, Intl.NumberFormat>();
function formatNumber(value: number | null, maximumFractionDigits = 1): string {
  if (value === null) return '—';
  let formatter = numberFormatters.get(maximumFractionDigits);
  if (!formatter) {
    formatter = new Intl.NumberFormat(undefined, { maximumFractionDigits });
    numberFormatters.set(maximumFractionDigits, formatter);
  }
  return formatter.format(value);
}

function formatPercent(value: number | null): string {
  return value === null ? '—' : `${formatNumber(value)}%`;
}

function formatTemperature(value: number | null): string {
  return value === null ? '—' : `${formatNumber(value)}°C`;
}

function formatCapacity(used: number | null, total: number | null, percent: number | null): string {
  if (used === null || total === null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let totalSize = Math.max(0, total);
  let unit = 0;
  while (totalSize >= 1024 && unit < units.length - 1) {
    totalSize /= 1024;
    unit += 1;
  }
  const usedSize = Math.max(0, used) / 1024 ** unit;
  const fmt = (size: number) => formatNumber(size, size >= 100 ? 0 : 1);
  return `${fmt(usedSize)} / ${fmt(totalSize)} ${units[unit]}${percent === null ? '' : ` · ${formatPercent(percent)}`}`;
}

function formatTime(value: number | null): string {
  return value === null ? '—' : formatLocalDateTime24(value);
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3_600);
  const minutes = Math.floor(seconds % 3_600 / 60);
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

interface MemoryPoolSelection {
  system: MemoryPoolStats | null;
  unified: MemoryPoolStats | null;
  gpu: MemoryPoolStats | null;
  fallback: MemoryPoolStats | null;
}

/** Split a scope's memory aggregate into the physical pools the UI renders:
 *    Sys (host-only) and Uni (unified) stay separate and are never merged;
 *    dedicated accelerator memory keeps its own row. `fallback` only carries
 *    the combined pool when a scope reports no split data at all. */
function memoryPoolsForSummary(summary: HardwareSummary): MemoryPoolSelection {
  const memory = summary.memory;
  const hasData = memory.usedBytes !== null || memory.utilizationPercent !== null;
  const system = memory.hostOnly ?? (
    memory.architecture === 'host-only' && hasData ? memory : null
  );
  const unified = memory.unified ?? (
    memory.architecture === 'unified' && hasData ? memory : null
  );
  const gpu = summary.acceleratorMemory.coverage.state === 'not-applicable'
    ? null
    : summary.acceleratorMemory;
  const fallback = system === null && unified === null && hasData ? memory : null;
  return { system, unified, gpu, fallback };
}

function SummaryCard({ label, value, state, gauge, detail, extra }: {
  label: string; value: ReactNode; state?: string; gauge?: ReactNode;
  detail?: string; extra?: ReactNode;
}) {
  return <article className="hardware-metric-card">
    <div className="hardware-metric-card-label">
      <span className="hardware-card-title">{label}</span>
      {state && state !== 'complete' && <span className={`hardware-coverage-state is-${state}`}>{state}</span>}
    </div>
    <div className="hardware-metric-value">{gauge ?? null}<strong>{value}</strong></div>
    {extra}
    {detail && <small className="hardware-metric-detail">{detail}</small>}
  </article>;
}

function TargetStatusDot({ target }: { target: HardwareCurrentTarget }) {
  const detail = target.availability === 'unavailable'
    ? `unavailable${target.safeErrorCode ? ` · ${target.safeErrorCode}` : ''}`
    : `${target.availability} · updated at ${formatTime(target.collectedAt)}`;
  return (
    <span
      className={`hardware-state-dot is-${target.availability}`}
      role="img"
      aria-label={`State ${detail}`}
      data-tooltip={detail}
      tabIndex={0}
    />
  );
}

function DeviceLayoutControl({ layout, onChange }: { layout: 'cards' | 'list'; onChange: (layout: 'cards' | 'list') => void }) {
  return <ToggleButtonGroup className={styles.layoutToggle} size="small" exclusive value={layout} aria-label="Device layout"
    onChange={(_, value: 'cards' | 'list' | null) => { if (value) onChange(value); }}>
    <ToggleButton value="cards" aria-label="Cards" data-tooltip="Cards" aria-pressed={layout === 'cards'}>
      <SvgIcon className={styles.layoutIcon} aria-hidden="true" viewBox="0 0 24 24"><path d="M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z" /></SvgIcon>
    </ToggleButton>
    <ToggleButton value="list" aria-label="List" data-tooltip="List" aria-pressed={layout === 'list'}>
      <SvgIcon className={styles.layoutIcon} aria-hidden="true" viewBox="0 0 24 24"><path d="M3 4h3v3H3zm5 0h13v3H8zM3 10h3v3H3zm5 0h13v3H8zM3 16h3v3H3zm5 0h13v3H8z" /></SvgIcon>
    </ToggleButton>
  </ToggleButtonGroup>;
}

function RealtimeTargets({ targets: devices, responseAvailable, layout, controls, controlEnabled, controlStale, onService }: {
  onService: (targetId: string, id: string, action: 'start' | 'stop') => Promise<void>;
  targets: HardwareCurrentTarget[]; responseAvailable: boolean; layout: 'cards' | 'list';
  controls: HardwareControlStatus[]; controlEnabled: boolean; controlStale: boolean;
}) {
  const { targets, ids, move, sensors, onDragEnd } = useTargetOrder(devices);
  const byId = new Map(controls.map((control) => [control.targetId, control]));
  function currentPanel(targetId: string) {
    const status = byId.get(targetId);
    return controlEnabled && !controlStale && status?.enabled && !status.errorCode ? status.panel : undefined;
  }
  function serviceControls(targetId: string) {
    const status = byId.get(targetId);
    if (!controlEnabled || !status?.panel) return null;
    return <ServiceControls panel={status.panel} stale={controlStale || !status.enabled || !!status.errorCode}
      onToggle={(id, action) => onService(targetId, id, action)} />;
  }
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}
      accessibility={{ screenReaderInstructions: { draggable: 'Use arrow keys, Home or End to reorder devices.' } }}>
      <SortableContext items={ids} strategy={layout === 'cards' ? rectSortingStrategy : verticalListSortingStrategy}>
      <section className="hardware-device-section" aria-label="Devices">
        {layout === 'cards' ? <div className={deviceStyles.deviceGrid}>
          {targets.map((target) => (
            <SortableTarget key={target.id} target={target} move={move}>
              {(sortProps, grip) => <InferenceDeviceCard sortProps={sortProps} grip={grip} target={target}
                responseAvailable={responseAvailable} panel={currentPanel(target.id)} headStatus={serviceControls(target.id)} />}
            </SortableTarget>
          ))}
        </div> : <div className="hardware-table-wrap">
        <table className="hardware-target-table" aria-label="Hardware target breakdown">
          <thead>
            <tr>
              <th>Device</th>
              <th>Uptime / reboot</th>
              <th>Load / CPU</th>
              <th>Memory</th>
              <th>Storage</th>
              <th>GPU usage (%/W)</th>
              <th>Temperature</th>
            </tr>
          </thead>
          <tbody>
            {targets.map((target) => {
              const pools = memoryPoolsForSummary(target.summary);
              return (
              <SortableTarget key={target.id} target={target} move={move}>
              {(sortProps, grip) => <tr {...sortProps}>
                <td>
                  <span className="hardware-device-name">
                    {grip}
                    {serviceControls(target.id)}
                    <TargetStatusDot target={target} />
                    <span>
                      <strong>{target.label}</strong>
                      <small>{target.role ?? target.groupId}</small>
                    </span>
                  </span>
                </td>
                <td>
                  {formatDuration(target.snapshot?.host.uptimeSeconds ?? null)}
                  <small>
                    {target.rebootedAt === null
                      ? 'No reboot marker'
                      : `Reboot ${formatTime(target.rebootedAt)} · cause unknown`}
                  </small>
                </td>
                <td>
                  <span className="hardware-cell-meter">
                    <PieGauge percent={target.summary.cpu.utilizationPercent} activity size={16} label={`${target.label} CPU utilization`} />
                    {formatNumber(target.summary.load.load1)} load · {formatPercent(target.summary.cpu.utilizationPercent)}
                  </span>
                  <small>{target.snapshot?.cpu.logicalCores ?? '—'} logical cores</small>
                </td>
                <td>
                  <MemoryPools
                    system={pools.system}
                    unified={pools.unified}
                    gpu={pools.gpu}
                    fallback={pools.fallback}
                    caption={(pool) => formatPercent(pool.utilizationPercent)}
                    compact
                  />
                </td>
                <td>
                  <span className="hardware-cell-meter">
                    <PieGauge percent={target.summary.storage.utilizationPercent} size={16} label={`${target.label} storage usage`} />
                    {formatCapacity(
                      target.summary.storage.usedBytes,
                      target.summary.storage.totalBytes,
                      target.summary.storage.utilizationPercent,
                    )}
                  </span>
                </td>
                <td className="hardware-gpu-cell">
                  <span>{formatPercent(target.summary.gpu.utilizationPercent)}</span>
                  <span>{target.summary.power.drawWatts === null ? '—' : `${formatNumber(target.summary.power.drawWatts)}W`}</span>
                </td>
                <td>
                  <TemperatureBar
                    temperatureC={target.summary.temperature.temperatureC}
                    warningC={target.summary.temperature.warningC}
                    criticalC={target.summary.temperature.criticalC}
                    label={`${target.label} temperature gauge`}
                  />
                  <small><span className="hw-temp">{formatTemperature(target.summary.temperature.temperatureC)}</span></small>
                </td>
              </tr>}
              </SortableTarget>
              );
            })}
          </tbody>
        </table>
      </div>}
      </section>
      </SortableContext>
    </DndContext>
  );
}

type HistoryValue = (point: HardwareHistoryPoint) => number | null;

function lineSegments(
  series: HardwareHistorySeries,
  valueAt: HistoryValue,
  from: number,
  to: number,
  min: number,
  max: number,
): Array<Array<{ x: number; y: number }>> {
  const spanX = Math.max(to - from, 1);
  const spanY = Math.max(max - min, 1);
  const segments: Array<Array<{ x: number; y: number }>> = [];
  let segment: Array<{ x: number; y: number }> = [];
  for (const point of series.points) {
    const value = valueAt(point);
    if (value === null || !Number.isFinite(value)) {
      if (segment.length) segments.push(segment);
      segment = [];
      continue;
    }
    segment.push({
      x: 36 + (point.at - from) / spanX * 452,
      y: 12 + (max - value) / spanY * 112,
    });
  }
  if (segment.length) segments.push(segment);
  return segments;
}

function HistoryChart({
  title,
  ariaLabel,
  detail,
  metrics,
  valueAt,
  summarySemantic,
  unit = '',
  fixedDomain,
  showReboots = false,
}: {
  title: string;
  ariaLabel: string;
  detail: string;
  metrics: HardwareMetricsResponse;
  valueAt: HistoryValue;
  summarySemantic: string;
  unit?: string;
  fixedDomain?: [number, number];
  showReboots?: boolean;
}) {
  const { tip, handlers } = useChartTip();
  const values = metrics.series.flatMap((series) => (
    series.points.flatMap((point) => {
      const value = valueAt(point);
      return value === null || !Number.isFinite(value) ? [] : [value];
    })
  ));
  const min = fixedDomain?.[0] ?? (values.length ? Math.min(...values) : 0);
  const max = fixedDomain?.[1] ?? (values.length ? Math.max(...values) : 1);
  const chartMin = fixedDomain ? min : min === max ? min - 1 : min;
  const chartMax = fixedDomain ? max : min === max ? max + 1 : max;
  const spanX = Math.max(metrics.to - metrics.from, 1);
  const pointPosition = (point: HardwareHistoryPoint, value: number) => ({
    x: 36 + (point.at - metrics.from) / spanX * 452,
    y: 12 + (chartMax - value) / Math.max(chartMax - chartMin, 1) * 112,
  });
  const pointTooltip = (
    series: HardwareHistorySeries,
    point: HardwareHistoryPoint,
    value: number,
  ): string[] => {
    const semantic = series.kind === 'summary' ? summarySemantic : 'Target series';
    const seriesLabel = series.kind === 'summary'
      ? `${metrics.scope.label} summary`
      : series.label;
    const coverage = series.kind === 'summary'
      ? `coverage ${point.collection.reportingTargets ?? metrics.rangeSummary.energy.reportingTargets}`
        + ` of ${point.collection.selectedTargets ?? metrics.rangeSummary.energy.selectedTargets} targets`
      : `coverage ${point.collection.validSamples} of ${point.collection.attempts} samples`;
    return [`${semantic} · ${seriesLabel}`, formatTime(point.at), `${formatNumber(value)}${unit}`, coverage];
  };
  return (
    <article className="hardware-history-card">
      <header><strong>{title}</strong><span>{detail}</span></header>
      <svg viewBox="0 0 500 144" role="img" aria-label={ariaLabel}>
        <line className="hardware-chart-axis" x1="36" y1="12" x2="36" y2="124" />
        <line className="hardware-chart-axis" x1="36" y1="124" x2="488" y2="124" />
        {[0, 1, 2].map((line) => (
          <line
            className="hardware-chart-gridline"
            x1="36"
            x2="488"
            y1={12 + line * 56}
            y2={12 + line * 56}
            key={line}
          />
        ))}
        {metrics.series.map((series, seriesIndex) => (
          <g
            className={`hardware-chart-series is-${series.kind} series-${seriesIndex % SERIES_COLORS.length}`}
            key={series.id}
          >
            {lineSegments(series, valueAt, metrics.from, metrics.to, chartMin, chartMax).map((segment, segmentIndex) => (
              segment.length === 1
                ? <circle cx={segment[0].x} cy={segment[0].y} r="2.5" key={segmentIndex} />
                : (
                  <polyline
                    points={segment.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ')}
                    key={segmentIndex}
                  />
                )
            ))}
            {series.points.map((point) => {
              const value = valueAt(point);
              if (value === null || !Number.isFinite(value)) return null;
              const position = pointPosition(point, value);
              const tooltip = pointTooltip(series, point, value);
              return (
                <circle
                  aria-label={tooltip.join(' · ')}
                  {...handlers(tooltip)}
                  className="hardware-chart-hit-point"
                  cx={position.x}
                  cy={position.y}
                  key={point.at}
                  r="7"
                  tabIndex={0}
                />
              );
            })}
            {showReboots && series.rebootMarkers.map((marker) => {
              const tooltip = [`Reboot marker · ${series.label}`, formatTime(marker.at), 'cause unknown'];
              return (
                <path
                  aria-label={tooltip.join(' · ')}
                  {...handlers(tooltip)}
                  className="hardware-reboot-marker"
                  d={`M ${36 + (marker.at - metrics.from) / spanX * 452} 5 l 5 8 h -10 z`}
                  key={`${marker.targetId}-${marker.at}`}
                />
              );
            })}
          </g>
        ))}
        <text className="hardware-chart-label" x="2" y="17">{formatNumber(chartMax)}</text>
        <text className="hardware-chart-label" x="2" y="126">{formatNumber(chartMin)}</text>
      </svg>
      <ChartTipLayer tip={tip} />
      {values.length === 0 && <p className="hardware-empty-copy">No samples in this window.</p>}
    </article>
  );
}

function HistoryMonitor({ metrics }: { metrics: HardwareMetricsResponse }) {
  const energy = metrics.rangeSummary.energy;
  const hasAcceleratorMemory = metrics.series.some((series) => (
    series.points.some((point) => point.metrics.acceleratorMemory.percent !== null)
  ));
  return (
    <>
      <div className={`hardware-history-summary${metrics.seriesMode === 'targets' ? ' is-legend-only' : ''}`}>
        {metrics.seriesMode !== 'targets' && (
          <SummaryCard
            label="Estimated board energy"
            value={`${formatNumber(energy.estimatedBoardEnergyWh)}Wh`}
            detail={`${energy.reportingTargets} / ${energy.selectedTargets} targets with power samples · gaps are not bridged`}
            state={energy.state}
          />
        )}
        <div className="hardware-series-legend" aria-label="History series legend">
          {metrics.series.map((series, index) => (
            <span key={series.id}>
              <i className={`series-${index % SERIES_COLORS.length}`} aria-hidden="true" />
              {series.label}
            </span>
          ))}
          <span><i className="is-reboot" aria-hidden="true" />Reboot marker · cause unknown</span>
        </div>
      </div>
      <div className="hardware-history-grid">
        <HistoryChart
          title="Normalized load"
          ariaLabel="Normalized load history"
          detail="1-minute load divided by selected logical cores"
          metrics={metrics}
          valueAt={(point) => point.metrics.normalizedLoad.mean}
          summarySemantic="Weighted average"
        />
        <HistoryChart
          title="CPU utilization"
          ariaLabel="CPU utilization history"
          detail="Core-weighted for summary series"
          metrics={metrics}
          valueAt={(point) => point.metrics.cpu.mean}
          summarySemantic="Weighted average"
          unit="%"
          fixedDomain={[0, 100]}
        />
        <HistoryChart
          title="System / unified memory"
          ariaLabel="System and unified memory history"
          detail="Used capacity; unified memory is counted once"
          metrics={metrics}
          valueAt={(point) => point.metrics.memory.percent}
          summarySemantic="Total"
          unit="%"
          fixedDomain={[0, 100]}
        />
        <HistoryChart
          title="Storage"
          ariaLabel="Storage utilization history"
          detail="Selected local block filesystems"
          metrics={metrics}
          valueAt={(point) => point.metrics.storage.percent}
          summarySemantic="Total"
          unit="%"
          fixedDomain={[0, 100]}
        />
        {hasAcceleratorMemory && (
          <HistoryChart
            title="Dedicated accelerator memory"
            ariaLabel="Dedicated accelerator memory history"
            detail="Separate physical accelerator pools only"
            metrics={metrics}
            valueAt={(point) => point.metrics.acceleratorMemory.percent}
            summarySemantic="Total"
            unit="%"
            fixedDomain={[0, 100]}
          />
        )}
        <HistoryChart
          title="Hottest temperature"
          ariaLabel="Hottest temperature history"
          detail="Maximum supported hardware sensor in each bucket"
          metrics={metrics}
          valueAt={(point) => point.metrics.temperature.max}
          summarySemantic="Hottest"
          unit="°C"
        />
        <HistoryChart
          title="Power"
          ariaLabel="Power history"
          detail="Shared scope and series selectors; missing samples stay gaps"
          metrics={metrics}
          valueAt={(point) => point.metrics.power.mean}
          summarySemantic="Total"
          unit="W"
        />
        <HistoryChart
          title="Average GPU utilization"
          ariaLabel="GPU utilization history"
          detail="Per-device average under the shared selectors"
          metrics={metrics}
          valueAt={(point) => point.metrics.gpu.mean}
          summarySemantic="Device average"
          unit="%"
          fixedDomain={[0, 100]}
        />
        <HistoryChart
          title="Target availability"
          ariaLabel="Target availability and reboot history"
          detail="Valid-sample coverage; boot-ID changes are marked without inferring a cause"
          metrics={metrics}
          valueAt={(point) => point.collection.availabilityPercent}
          summarySemantic="Coverage"
          unit="%"
          fixedDomain={[0, 100]}
          showReboots
        />
      </div>
    </>
  );
}

export function HardwareMonitor() {
  const [layout, setLayout] = useState<'cards' | 'list'>('cards');
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [topology, setTopology] = useState<HardwareTopologyResponse | null>(null);
  const [topologyError, setTopologyError] = useState<string | null>(null);
  const [statusResult, setStatusResult] = useState<{ scope: string; data: HardwareStatusResponse } | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [metricsResult, setMetricsResult] = useState<{ key: string; data: HardwareMetricsResponse } | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [controlResult, setControlResult] = useState<{ enabled: boolean; targets: HardwareControlStatus[] } | null>(null);
  const [controlStale, setControlStale] = useState(false);
  const statusSequence = useRef(0);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [enrollGenerated, setEnrollGenerated] = useState<{ id: string; command: string; windowsCommand: string } | null>(null);
  const [enrollRows, setEnrollRows] = useState<EngineEnrollmentRow[]>([]);
  const [enrollEnabled, setEnrollEnabled] = useState<boolean | null>(null);
  const [enrollError, setEnrollError] = useState('');
  const [stagedRevokes, setStagedRevokes] = useState<string[]>([]);
  const enrollSnapshotVersion = useRef(0);
  const enrollDialogSession = useRef(0);
  const statusAbort = useRef<AbortController | null>(null);
  const metricsSequence = useRef(0);
  const metricsAbort = useRef<AbortController | null>(null);
  const controlRequestInFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api.hardwareTopology(controller.signal).then((data) => {
      if (!active) return;
      setTopology(data);
      setTopologyError(null);
    }).catch((error: unknown) => {
      if (!active || isAbortError(error)) return;
      setTopologyError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const pathHasHistory = location.pathname.replace(/\/$/, '').endsWith('/history');
  const legacyView = searchParams.get('view');
  const routeView: HardwareView = pathHasHistory ? 'history'
    : legacyView === 'history' || legacyView === 'realtime' ? legacyView : 'realtime';
  const selectors = useMemo(
    () => canonicalHardwareSelectors(searchParams, topology ?? { enabled: false, groups: [], targets: [], endpoints: [] }, routeView),
    [searchParams, topology, routeView],
  );

  useEffect(() => {
    if (searchParams.has('view')) {
      const params = new URLSearchParams(searchParams);
      params.delete('view');
      navigate({
        pathname: routeView === 'history' ? '/hardware/history' : '/hardware',
        search: params.toString() ? `?${params}` : '',
      }, { replace: true });
      return;
    }
    if (!topology) return;
    const canonical = paramsFor(selectors);
    if (canonical.toString() !== searchParams.toString()) {
      setSearchParams(canonical, { replace: true });
    }
  }, [location.pathname, navigate, routeView, searchParams, selectors, setSearchParams, topology]);

  const updateSelector = useCallback(<Key extends keyof HardwareSelectors>(
    key: Key,
    value: HardwareSelectors[Key],
  ) => {
    const next = { ...selectors, [key]: value };
    if (key === 'view') {
      navigate({ pathname: next.view === 'history' ? '/hardware/history' : '/hardware', search: `?${paramsFor(next)}` });
      return;
    }
    setSearchParams(paramsFor(next), { replace: true });
  }, [navigate, selectors, setSearchParams]);

  const refreshStatus = useCallback(async () => {
    if (!topology?.enabled || topology.targets.length === 0) return;
    const sequence = ++statusSequence.current;
    statusAbort.current?.abort();
    const controller = new AbortController();
    statusAbort.current = controller;
    try {
      const data = await api.hardwareStatus(selectors.scope, controller.signal);
      if (sequence !== statusSequence.current) return;
      setStatusResult({ scope: selectors.scope, data });
      setStatusError(null);
      announceHardwareRefresh({ nextMs: 5_000, updatedAt: data.generatedAt });
    } catch (error) {
      if (sequence !== statusSequence.current || isAbortError(error)) return;
      setStatusError(error instanceof Error ? error.message : String(error));
    }
  }, [selectors.scope, topology]);

  const refreshControls = useCallback(async () => {
    if (controlRequestInFlight.current) return;
    controlRequestInFlight.current = true;
    try {
      const data = await api.hardwareControl();
      setControlResult(previous => ({ ...data, targets: data.targets.map(status => {
        if (!status.errorCode) return status;
        const panel = previous?.targets.find(t => t.targetId === status.targetId)?.panel;
        return panel ? { ...status, panel } : status;
      }) }));
      setControlStale(false);
    } catch {
      // Keep the last known snapshot so the switch stays visible but disabled while the
      // control agent is busy or briefly unreachable, for instance mid model swap.
      setControlStale(true);
    } finally {
      controlRequestInFlight.current = false;
    }
  }, []);

  const acceptEnrollments = useCallback((data: EngineEnrollmentsSnapshot) => {
    enrollSnapshotVersion.current++;
    setEnrollEnabled(data.enabled);
    setEnrollRows(data.enrollments.map((row) => ({
      id: row.id, name: row.deviceName || row.nameHint || row.id, profile: row.profile,
      status: row.usedAt !== null ? 'enrolled' : row.expiresAt <= Date.now() ? 'expired' : 'pending',
      createdAt: row.usedAt ?? row.createdAt,
    })));
  }, []);

  const refreshEnrollments = useCallback(async () => {
    const request = ++enrollSnapshotVersion.current;
    const data = await api.engineEnrollments();
    if (request === enrollSnapshotVersion.current) acceptEnrollments(data);
  }, [acceptEnrollments]);

  useEffect(() => {
    if (!enrollOpen) return;
    const stop = watchEngineEnrollments(acceptEnrollments);
    const refresh = () => void refreshEnrollments().catch(() => setEnrollError('Could not load enrollment status.'));
    refresh();
    const interval = window.setInterval(refresh, 15_000);
    return () => {
      enrollSnapshotVersion.current++;
      stop();
      window.clearInterval(interval);
    };
  }, [enrollOpen, refreshEnrollments, acceptEnrollments]);

  const closeEnrollment = useCallback(() => {
    enrollDialogSession.current++;
    setEnrollGenerated(null);
    setEnrollError('');
    setEnrollOpen(false);
  }, []);

  const createEnrollment = useCallback(async () => {
    const session = enrollDialogSession.current;
    setEnrollError('');
    try {
      const created = await api.createEngineEnrollment();
      // The token command belongs only to the dialog that requested it.
      if (session === enrollDialogSession.current) setEnrollGenerated(created);
    } catch {
      if (session === enrollDialogSession.current) setEnrollError('Could not create the enrollment token.');
      return;
    }
    await refreshEnrollments().catch(() => {
      if (session === enrollDialogSession.current) setEnrollError('Could not load enrollment status.');
    });
  }, [refreshEnrollments]);

  const unenroll = useCallback(async (id: string) => {
    setEnrollError('');
    setStagedRevokes((ids) => [...ids, id]);
    try {
      await api.revokeEngineEnrollment(id);
      enrollSnapshotVersion.current++;
      setEnrollRows((rows) => rows.filter((row) => row.id !== id));
      setEnrollGenerated((generated) => generated?.id === id ? null : generated);
    } catch {
      setEnrollError('Could not revoke the enrollment.');
    } finally {
      setStagedRevokes((ids) => ids.filter((staged) => staged !== id));
    }
  }, []);

  const historyKey = `${selectors.scope}|${selectors.series}|${selectors.range}`;
  const refreshMetrics = useCallback(async () => {
    if (!topology?.enabled || topology.targets.length === 0) return;
    const sequence = ++metricsSequence.current;
    metricsAbort.current?.abort();
    const controller = new AbortController();
    metricsAbort.current = controller;
    const window = historyWindow(selectors.range, Date.now());
    try {
      const data = await api.hardwareMetrics({
        scope: selectors.scope,
        series: selectors.series,
        ...window,
      }, controller.signal);
      if (sequence !== metricsSequence.current) return;
      setMetricsResult({ key: historyKey, data });
      setMetricsError(null);
      announceHardwareRefresh({ nextMs: 60_000, updatedAt: Date.now() });
    } catch (error) {
      if (sequence !== metricsSequence.current || isAbortError(error)) return;
      setMetricsError(error instanceof Error ? error.message : String(error));
    }
  }, [historyKey, selectors.range, selectors.scope, selectors.series, topology]);

  // One Realtime cadence for both snapshots: telemetry plus the control state
  // the switch needs. Control rides this cycle instead of running its own
  // timer, so the page issues one refresh round rather than two clocks.
  const refreshRealtime = useCallback(async () => {
    await Promise.all([refreshStatus(), refreshControls()]);
  }, [refreshControls, refreshStatus]);

  useEffect(() => {
    if (selectors.view !== 'realtime') return;
    void refreshRealtime();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshRealtime();
    }, REALTIME_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') void refreshRealtime();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      statusAbort.current?.abort();
      statusSequence.current += 1;
    };
  }, [refreshRealtime, selectors.view]);

  useEffect(() => {
    if (selectors.view !== 'history') return;
    void refreshMetrics();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshMetrics();
    }, 60_000);
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') void refreshMetrics();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      metricsAbort.current?.abort();
      metricsSequence.current += 1;
    };
  }, [refreshMetrics, selectors.view]);

  useEffect(() => {
    const onManualRefresh = () => {
      if (document.visibilityState === 'hidden') return;
      if (selectors.view === 'realtime') void refreshRealtime();
      else void refreshMetrics();
    };
    window.addEventListener(HARDWARE_REFRESH_NOW_EVENT, onManualRefresh);
    return () => window.removeEventListener(HARDWARE_REFRESH_NOW_EVENT, onManualRefresh);
  }, [refreshMetrics, refreshRealtime, selectors.view]);

  const status = statusResult?.scope === selectors.scope ? statusResult.data : null;
  const metrics = metricsResult?.key === historyKey ? metricsResult.data : null;
  const unavailable = topology && (!topology.enabled || topology.targets.length === 0);

  return (
    <div className={styles.root}>
    <>
      <Box className={`${styles.viewBand} hardware-view-band`}>
      <SquareTabs
        idPrefix="hardware-view"
        tabs={[
          { value: 'realtime', label: 'Realtime' },
          { value: 'history', label: 'History' },
        ]}
        value={selectors.view}
        onChange={(value) => updateSelector('view', value as HardwareView)}
        ariaLabel="Hardware control panel view"
      />
      {selectors.view === 'realtime' && <DeviceLayoutControl layout={layout} onChange={setLayout} />}
      </Box>
      <PageBody isDocument={false}>
        <div className="hardware-monitor">
      {selectors.view === 'realtime' && (
        <div><Button onClick={() => setEnrollOpen(true)}>Engine enrollment</Button></div>
      )}

      {topologyError && <div className={`error-box ${adminUI.errorBox}`}>{topologyError}</div>}
      {!topology && !topologyError && <div className={`${adminUI.adminLoading} ${adminUI.adminLoadingPanel}`}>Loading hardware topology</div>}
      {unavailable && <div className="hardware-disabled-state">No hardware targets configured</div>}

      {topology && !unavailable && (
        <>
          {selectors.view === 'history' && (
            <div className="hardware-selector-bar">
              <label>
                Range
                <select
                  value={selectors.range}
                  onChange={(event) => updateSelector('range', event.target.value as HardwareRange)}
                >
                  {HARDWARE_RANGES.map((range) => (
                    <option value={range.id} key={range.id}>{range.label}</option>
                  ))}
                </select>
              </label>
            </div>
          )}


          {selectors.view === 'realtime' && (
            <>
              {statusError && status && (
                <div className="hardware-safe-response">
                  Showing last safe response after a refresh error: {statusError}
                </div>
              )}
              {statusError && !status && <div className={`error-box ${adminUI.errorBox}`}>{statusError}</div>}
              {!status && !statusError && <div className={`${adminUI.adminLoading} ${adminUI.adminLoadingPanel}`}>Loading realtime telemetry</div>}
              {status && (
                <>
                  <RealtimeTargets targets={status.targets} responseAvailable={!statusError} layout={layout}
                    controls={controlResult?.targets ?? []} controlEnabled={controlResult?.enabled ?? false}
                    controlStale={controlStale} onService={async (targetId, id, action) => {
                      try { await api.setHardwareService(targetId, id, action); }
                      finally { await refreshControls(); }
                    }} />
                </>
              )}
            </>
          )}

          {selectors.view === 'history' && (
            <>
              {metricsError && metrics && (
                <div className="hardware-safe-response">
                  Showing last safe history response after a refresh error: {metricsError}
                </div>
              )}
              {metricsError && !metrics && <div className={`error-box ${adminUI.errorBox}`}>{metricsError}</div>}
              {!metrics && !metricsError && <div className={`${adminUI.adminLoading} ${adminUI.adminLoadingPanel}`}>Loading history telemetry</div>}
              {metrics && <HistoryMonitor metrics={metrics} />}
            </>
          )}
        </>
      )}
        </div>
      </PageBody>
      <EngineEnrollDialog
        open={enrollOpen}
        onClose={closeEnrollment}
        enabled={enrollEnabled}
        error={enrollError}
        generated={enrollGenerated}
        onCreateToken={() => void createEnrollment()}
        enrollments={enrollRows.filter((row) => !stagedRevokes.includes(row.id))}
        onUnenroll={(id) => void unenroll(id)}
      />
    </>
    </div>
  );
}
