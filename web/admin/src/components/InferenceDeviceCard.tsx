import { type ReactNode } from 'react';
import { formatLocalDateTime24 } from '@hub/shared';
import type { HardwareCurrentTarget, InferenceRate, InferenceSlot } from '../api';
import type { HardwareControlStatus } from '../../../../server/src/hardwareControl';
import { PieGauge, UsageBar, temperatureBands } from '../hardwareVisuals';
import { HardwareModeSwitch } from './HardwareModeSwitch';
import styles from './InferenceDeviceCard.module.css';

const BASIS: Record<InferenceRate['basis'], string> = {
  'sliding-window': 'Live sliding window',
  'active-slot-mean': 'Active-slot mean',
  'engine-prefill-mean': 'Engine-reported prefill mean',
  'health-counter-window': 'Live aggregate · health counter window',
  'completed-window-uncached': 'Completed-window prefill mean (uncached)',
  'completed-request': 'Last completed-request mean',
};
const STATES: Record<InferenceSlot['state'], string> = {
  fresh: 'Fresh', stale: 'Stale', unavailable: 'Unavailable', disabled: 'Disabled', pending: 'Awaiting sample', unsupported: 'Unsupported backend',
};
const PHASES: Record<InferenceSlot['phase'], string> = {
  idle: 'Idle', unloaded: 'Unloaded', prefilling: 'Prefilling', decoding: 'Decoding', mixed: 'Prefilling + decoding', unknown: 'Activity unknown',
};
function format(value: number | null, suffix = ''): string {
  return value === null ? '—' : `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })}${suffix}`;
}
function time(at: number | null): string {
  return at === null ? '—' : formatLocalDateTime24(at);
}
function rateIsLive(label: 'Decode' | 'Prefill', rate: InferenceRate, phase: InferenceSlot['phase'], sampledAt: number | null): boolean {
  const active = label === 'Decode' ? phase === 'decoding' || phase === 'mixed'
    : phase === 'prefilling' || phase === 'mixed';
  const liveBasis = label === 'Decode'
    ? ['sliding-window', 'active-slot-mean', 'health-counter-window'].includes(rate.basis)
    : ['engine-prefill-mean', 'health-counter-window'].includes(rate.basis);
  return active && liveBasis && sampledAt !== null && rate.measuredAt >= sampledAt;
}

function RateTile({ label, rate, active, peak }: { label: 'Decode' | 'Prefill'; rate: InferenceRate | null; active: boolean; peak: number | null }) {
  const values = [
    { label: 'Realtime', value: active ? rate?.value ?? null : null, className: styles['engine-rate-live'] },
    { label: 'Last reading', value: active ? null : rate?.value ?? null, className: styles['engine-rate-expired'] },
    { label: '60s peak', value: peak, className: styles['engine-rate-peak'] },
  ];
  return <div data-rate-tile aria-label={`${label} (tok/s)`}>
    <small>{label} (tok/s)</small>
    <strong className={styles['engine-rate']}>
      {values.map((item, index) => <span key={item.label}>
        {index > 0 && ' / '}<span tabIndex={0} data-tooltip={item.label} className={item.value === null ? undefined : item.className}>{item.value === null ? '—' : item.value.toLocaleString(undefined, { maximumFractionDigits: 1, useGrouping: false })}</span>
      </span>)}
    </strong>
  </div>;
}

function MemoryMeter({ label, name, memory }: {
  label: string; name: string;
  memory: { utilizationPercent: number | null; usedBytes: number | null; totalBytes: number | null };
}) {
  const capacity = memory.usedBytes === null || memory.totalBytes === null ? '—'
    : `${format(memory.usedBytes / 1024 ** 3)} / ${format(memory.totalBytes / 1024 ** 3)} GiB`;
  return <><span>{label}</span><div className={styles['device-memory-track']}>
    <small className={styles['device-memory-caption']}>{format(memory.utilizationPercent, '%')} · {capacity}</small>
    <UsageBar percent={memory.utilizationPercent} label={name} />
  </div></>;
}

function DiskMeter({ target }: { target: HardwareCurrentTarget }) {
  const { usedBytes, totalBytes, utilizationPercent } = target.summary.storage;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const unit = totalBytes !== null && totalBytes > 0
    ? Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(totalBytes) / Math.log(1000)))) : 0;
  const capacity = usedBytes === null || totalBytes === null ? 'No capacity data'
    : `${format(usedBytes / 1000 ** unit)} / ${format(totalBytes / 1000 ** unit)} ${units[unit]}`;
  return <div className={styles['device-meter']} tabIndex={0} data-tooltip={`Disk usage · ${capacity}`}>
    <PieGauge percent={utilizationPercent} size={32} label={`${target.label} card disk usage`} />
    <div><small>DISK</small><strong>{format(utilizationPercent, '%')}</strong></div>
  </div>;
}

function effectiveState(slot: InferenceSlot, responseAvailable: boolean): InferenceSlot['state'] {
  // A failed refresh cannot retain fresh-looking engine data on either surface.
  return slot.state === 'fresh' && (!responseAvailable || slot.sampledAt === null || Date.now() - slot.sampledAt > 15_000)
    ? 'stale' : slot.state;
}

function CardStatus({ target, responseAvailable }: { target: HardwareCurrentTarget; responseAvailable: boolean }) {
  const details = [
    `Hardware ${target.availability} · sampled at ${time(target.collectedAt)}`,
    `Last attempt ${time(target.latestAttempt?.collectedAt ?? null)}${target.safeErrorCode ? ` · ${target.safeErrorCode}` : ''}`,
    ...(target.inferenceSlots ?? []).map((slot) => {
      const state = effectiveState(slot, responseAvailable);
      const rateInfo = (label: 'Decode' | 'Prefill', rate: InferenceRate | null) => {
        const live = state === 'fresh' && rate !== null && rateIsLive(label, rate, slot.phase, slot.sampledAt);
        return `${label}: ${rate ? `${live ? 'Live' : 'Last reading'} · ${BASIS[rate.basis]} · Measured at ${time(rate.measuredAt)}` : 'Rate unavailable'}`;
      };
      return [
        `${slot.endpointName} · ${STATES[state]}`,
        rateInfo('Decode', slot.decode), rateInfo('Prefill', slot.prefill),
        `Engine metrics · sampled at ${time(slot.sampledAt)}`,
        `Last attempt ${time(slot.lastAttemptAt)}${slot.errorCode ? ` · ${slot.errorCode}` : ''}`,
      ].join('\n');
    }),
  ].join('\n\n');
  return <span className={`hardware-state-dot is-${target.availability}`} role="img" tabIndex={0}
    data-tooltip={details} aria-label={`${target.label} status · hardware ${target.availability}`} />;
}

function Thermometer({ domain, temperatureC, warningC, criticalC, powerDrawWatts, targetLabel, unavailable }: {
  domain: string; temperatureC: number | null; warningC: number | null; criticalC: number | null;
  powerDrawWatts: number | null; targetLabel: string; unavailable: boolean;
}) {
  const bands = temperatureBands(temperatureC, warningC, criticalC);
  const fill = temperatureC === null ? null : Math.min(1, Math.max(0, temperatureC / bands.domainMax));
  const reading = unavailable ? null : temperatureC;
  return <div className={styles['device-thermal']}>
    <small>{domain}</small>
    <strong>{format(reading, '°C')}</strong>
    <svg className={`${styles['device-thermometer']} ${styles[`tone-${bands.tone ?? 'unknown'}`] ?? ''}`} viewBox="0 0 28 64" role="img"
      aria-label={`${targetLabel} ${domain} temperature${reading === null ? ': no data' : ` ${format(reading, '°C')}`}`}>
      <path d="M8 47V7a4 4 0 0 1 8 0v40a8 8 0 1 1-8 0Z" fill="var(--panel-hi)" stroke="var(--border-hi)" strokeWidth="2" />
      <path d="M18 12h7M18 24h5M18 36h7" stroke="currentColor" strokeWidth="1.5" />
      {fill !== null && <g data-thermometer-fill fill="currentColor">
        <rect x="10" y={48 - fill * 41} width="4" height={fill * 41 + 6} rx="2" />
        <circle cx="12" cy="54" r="5" />
      </g>}
    </svg>
    <small>{format(powerDrawWatts, 'W')}</small>
  </div>;
}

/**
 * Devices with both domains show two meters, CPU left and GPU right; a
 * single-domain host keeps the one meter it has, and a unified-memory host
 * (one shared thermal budget across SoC and GPU) shows a single SoC meter.
 * A domain with no reading at all still renders its meter so the layout is
 * stable across samples, but a domain the host cannot ever report is dropped
 * entirely.
 */
function DomainThermometers({ target }: { target: HardwareCurrentTarget }) {
  const { sensors, memory } = target.summary;
  const gpuEverReports = sensors.gpu.temperatureCoverage.state !== 'unsupported'
    || sensors.gpu.powerCoverage.state !== 'unsupported';
  const cpuEverReports = sensors.cpu.temperatureCoverage.state !== 'unsupported'
    || sensors.cpu.powerCoverage.state !== 'unsupported';
  if (memory.architecture === 'unified' || (!cpuEverReports && !gpuEverReports)) {
    // Unified memory shares one thermal budget: the hottest sensor and the
    // total draw describe it, and hosts with no sensor data at all keep the
    // same reading rather than an empty layout.
    const { temperatureC, warningC, criticalC } = target.summary.temperature;
    const unified = memory.architecture === 'unified';
    return <div className={styles['device-thermals']} role="group" aria-label={`${target.label} thermal meters`}>
      <Thermometer domain={unified ? 'SoC' : 'Temp'} temperatureC={temperatureC} warningC={warningC} criticalC={criticalC}
        powerDrawWatts={target.summary.power.drawWatts} targetLabel={target.label} unavailable={false} />
    </div>;
  }
  return <div className={styles['device-thermals']} role="group" aria-label={`${target.label} thermal meters`}>
    {cpuEverReports && <Thermometer domain="CPU" temperatureC={sensors.cpu.temperatureC} warningC={sensors.cpu.warningC}
      criticalC={sensors.cpu.criticalC} powerDrawWatts={sensors.cpu.powerDrawWatts} targetLabel={target.label}
      unavailable={sensors.cpu.temperatureCoverage.state === 'unavailable'} />}
    {gpuEverReports && <Thermometer domain="GPU" temperatureC={sensors.gpu.temperatureC} warningC={null} criticalC={null}
      powerDrawWatts={sensors.gpu.powerDrawWatts} targetLabel={target.label}
      unavailable={sensors.gpu.temperatureCoverage.state === 'unavailable'} />}
  </div>;
}

function EngineSlot({ slot, responseAvailable }: { slot: InferenceSlot; responseAvailable: boolean }) {
  const state = effectiveState(slot, responseAvailable);
  const fresh = state === 'fresh';
  const running = fresh ? slot.running : null;
  const queued = fresh ? slot.queued : null;
  const counts = [running === null ? 'Running unknown' : `${running} running`,
    queued === null ? 'Queue unknown' : `${queued} queued`];
  if (fresh && slot.capacity !== null) counts.push(`${slot.capacity} ${slot.capacity === 1 ? 'slot' : 'slots'}`);
  return <section className={styles.engineSurface} aria-label={`${slot.endpointName} engine metrics`} data-state={state}>
    <header>
      <strong>{slot.backendLabel || slot.backend || 'Engine'}</strong>
      <span className={styles['engine-state']}>{STATES[state]}</span>
    </header>
    <div><strong>{slot.endpointName}</strong><small>{slot.models.join(' · ') || 'Model unknown'}</small>
      {/* An unfresh slot carries the last read, not the current one. A context
          length is the kind of number an operator acts on, so it disappears
          rather than being shown as if it still held. */}
      {fresh && slot.contextLength !== null && <small>Context {format(slot.contextLength)} tokens</small>}</div>
    {slot.targetIds.length > 1 && <div className={styles['engine-shared']}>Shared endpoint · cluster-wide</div>}
    <div>
      <strong>{counts.join(' · ')}</strong>
      {fresh && slot.runningBasis === 'health-inflight' && <small>Health in-flight count · not scheduler occupancy</small>}
      {fresh && slot.runningBasis === 'occupied-slots' && <small>Reported occupied slots</small>}
    </div>
    {fresh && <span className={styles['engine-work']}>{PHASES[slot.phase]}</span>}
    <div className={styles['engine-rates']}>
      <RateTile label="Prefill" peak={fresh ? slot.prefillPeak ?? null : null} rate={slot.prefill} active={fresh && slot.prefill !== null && rateIsLive('Prefill', slot.prefill, slot.phase, slot.sampledAt)} />
      <RateTile label="Decode" peak={fresh ? slot.decodePeak ?? null : null} rate={slot.decode} active={fresh && slot.decode !== null && rateIsLive('Decode', slot.decode, slot.phase, slot.sampledAt)} />
    </div>
  </section>;
}

export function InferenceDeviceCard({ target, responseAvailable = true, controlStatus, controlEnabled = false, controlStale = false, onSetMode, headStatus }: {
  target: HardwareCurrentTarget; responseAvailable?: boolean;
  controlStatus?: HardwareControlStatus | null; controlEnabled?: boolean; controlStale?: boolean; onSetMode?: (mode: string) => Promise<void>;
  /** Replaces the header mode switch area (e.g. the service-settings gear). */
  headStatus?: ReactNode;
}) {
  const s = target.summary;
  const memory = s.memory;
  const memoryLabel = memory.architecture === 'unified' ? 'Unified RAM' : 'System RAM';
  return <article className={styles.surface} aria-label={`${target.label} device`}>
    <header className={styles['device-head']}><div className={styles['device-head-id']}>
      <CardStatus target={target} responseAvailable={responseAvailable} />
      <strong className={styles['device-name']}>{target.label}</strong>
    </div><div className={styles['device-head-status']}>
      {headStatus ?? (controlStatus && onSetMode && <HardwareModeSwitch targetId={target.id} status={controlStatus ?? null} enabled={controlEnabled} stale={controlStale} onSetMode={onSetMode} />)}
    </div></header>
    <div className={styles['device-sensors']}>
      <div className={styles['device-activity']}>
        <div className={styles['device-meter']}><PieGauge percent={s.gpu.utilizationPercent} activity size={32} label={`${target.label} card GPU`} />
          <div><small>GPU</small><strong>{format(s.gpu.utilizationPercent, '%')}</strong></div></div>
        <div className={styles['device-meter']}><PieGauge percent={s.cpu.utilizationPercent} activity size={32} label={`${target.label} card CPU`} />
          <div><small>CPU</small><strong>{format(s.cpu.utilizationPercent, '%')}</strong></div></div>
        <DiskMeter target={target} />
      </div>
      <div className={styles['device-memory-thermal']}>
        <div className={styles['device-memory']}>
          <MemoryMeter label={memoryLabel} name={`${target.label} card RAM usage`} memory={memory} />
          {s.acceleratorMemory.coverage.state !== 'not-applicable'
            && <MemoryMeter label="GPU VRAM" name={`${target.label} card VRAM usage`} memory={s.acceleratorMemory} />}
        </div>
        <DomainThermometers target={target} />
      </div>
    </div>
    <div className={styles['device-inference-area']}>
      {(target.inferenceSlots ?? []).length > 0
        ? target.inferenceSlots.map((slot) => <EngineSlot key={slot.endpointId} slot={slot} responseAvailable={responseAvailable} />)
        : <div className={styles.engineSurface}><small>No inference endpoint bound</small></div>}
    </div>
  </article>;
}
