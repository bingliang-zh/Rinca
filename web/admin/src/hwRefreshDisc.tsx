/**
 * Topbar refresh countdown for the Hardware Monitor page.
 *
 * The HardwareMonitor view polls Realtime every 5 s and History every 60 s.
 * On every successful payload arrival it dispatches a window event carrying
 * the next expected interval and the server timestamp; the shared admin
 * Layout renders this small countdown disc right of the topbar title and
 * remounts it on each arrival, restarting the pure-CSS drain (no JS ticking).
 * The arc drains clockwise over the interval, the tone turns warn past one
 * missed cycle and error past two, mirroring the three-tone state convention
 * of the page's visual encodings.
 */
import type { CSSProperties } from 'react';
import { formatLocalDateTime24 } from '@hub/shared';
import styles from './hwRefreshDisc.module.css';

export const HARDWARE_REFRESH_EVENT = 'ai-proxy-hub:hardware-refresh';
/** Clicking the topbar disc asks the visible view to refresh immediately. */
export const HARDWARE_REFRESH_NOW_EVENT = 'ai-proxy-hub:hardware-refresh-now';

/** Detail of the HwRefreshEvent CustomEvent: the clock of the countdown. */
export interface HardwareRefreshDetail {
  /** Local time (ms) when the payload that started this countdown arrived. */
  at: number;
  /** Length of the poll interval this countdown displays. */
  nextMs: number;
  /** Server-generated stamp of the arrived payload, or null when unknown. */
  updatedAt: number | null;
}

/** Dispatch a refresh-arrival event from a polling success path. */
export function announceHardwareRefresh(detail: { nextMs: number; updatedAt: number | null }): void {
  window.dispatchEvent(new CustomEvent<HardwareRefreshDetail>(HARDWARE_REFRESH_EVENT, {
    detail: { ...detail, at: Date.now() },
  }));
}

/** Ask the Hardware Monitor page to trigger an immediate refresh. */
export function requestHardwareRefresh(): void {
  window.dispatchEvent(new CustomEvent(HARDWARE_REFRESH_NOW_EVENT));
}

const DISC = 18;
const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * Pure-CSS countdown: the `--hw-interval` custom property drives both the
 * clockwise arc drain and the two-step tone shift that run once per mount,
 * so every payload arrival just remounts the component with a new value.
 */
export function HardwareRefreshDisc({ nextMs, updatedAt }: { nextMs: number; updatedAt: number | null }) {
  const updated = updatedAt === null
    ? 'Hardware telemetry not updated yet'
    : `Hardware telemetry updated ${formatLocalDateTime24(updatedAt)}`;
  return (
    <button
      type="button"
      className={styles.disc}
      style={{ '--hw-interval': `${nextMs}ms` } as CSSProperties}
      data-tooltip={`${updated} · click to refresh now`}
      aria-label={`${updated} · refresh hardware telemetry now`}
      onClick={requestHardwareRefresh}
    >
      <svg width={DISC} height={DISC} viewBox="0 0 18 18" aria-hidden="true">
        <circle className={styles.track} cx="9" cy="9" r={RADIUS} />
        <circle
          className={styles.arc}
          cx="9"
          cy="9"
          r={RADIUS}
          strokeDasharray={CIRCUMFERENCE}
          transform="rotate(-90 9 9)"
        />
      </svg>
    </button>
  );
}
