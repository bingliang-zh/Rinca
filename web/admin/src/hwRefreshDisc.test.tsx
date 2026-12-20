// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import styles from './hwRefreshDisc.module.css';
import {
  HARDWARE_REFRESH_EVENT,
  HARDWARE_REFRESH_NOW_EVENT,
  HardwareRefreshDisc,
  announceHardwareRefresh,
  requestHardwareRefresh,
  type HardwareRefreshDetail,
} from './hwRefreshDisc';

const T0 = 1_800_000_000_000;
const CIRCUMFERENCE = 2 * Math.PI * 7;

describe('refresh events', () => {
  it('announceHardwareRefresh stamps the arrival clock on the event detail', () => {
    const details: HardwareRefreshDetail[] = [];
    const handler = (event: Event) => details.push((event as CustomEvent<HardwareRefreshDetail>).detail);
    window.addEventListener(HARDWARE_REFRESH_EVENT, handler);
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    announceHardwareRefresh({ nextMs: 5_000, updatedAt: T0 });
    vi.useRealTimers();
    window.removeEventListener(HARDWARE_REFRESH_EVENT, handler);
    expect(details).toEqual([{ at: T0, nextMs: 5_000, updatedAt: T0 }]);
  });

  it('requestHardwareRefresh asks the visible view to refresh immediately', () => {
    const handler = vi.fn();
    window.addEventListener(HARDWARE_REFRESH_NOW_EVENT, handler);
    requestHardwareRefresh();
    expect(handler).toHaveBeenCalledTimes(1);
    window.removeEventListener(HARDWARE_REFRESH_NOW_EVENT, handler);
  });
});

describe('HardwareRefreshDisc', () => {
  afterEach(cleanup);

  it('renders a pure-CSS countdown armed with the next poll interval', () => {
    render(<HardwareRefreshDisc nextMs={5_000} updatedAt={T0} />);
    const disc = screen.getByRole('button', { name: /Hardware telemetry updated/ }) as HTMLButtonElement;
    expect(disc.classList.contains(styles.disc)).toBe(true);
    expect(disc.style.getPropertyValue('--hw-interval')).toBe('5000ms');
    expect(screen.getByRole('button', { name: /refresh hardware telemetry now/ })).toBeTruthy();
    const arc = document.querySelector(`.${styles.arc}`) as SVGCircleElement;
    expect(Number(arc.getAttribute('stroke-dasharray'))).toBeCloseTo(CIRCUMFERENCE, 2);
    expect(arc.getAttribute('stroke-dashoffset')).toBe(null);
  });

  it('tells viewers the telemetry has not arrived yet when updatedAt is null', () => {
    render(<HardwareRefreshDisc nextMs={60_000} updatedAt={null} />);
    expect(screen.getByRole('button', { name: /Hardware telemetry not updated yet/ })).toBeTruthy();
  });

  it('asks the visible view for an immediate refresh when clicked', () => {
    const handler = vi.fn();
    window.addEventListener(HARDWARE_REFRESH_NOW_EVENT, handler);
    render(<HardwareRefreshDisc nextMs={5_000} updatedAt={T0} />);
    fireEvent.click(screen.getByRole('button'));
    expect(handler).toHaveBeenCalledTimes(1);
    window.removeEventListener(HARDWARE_REFRESH_NOW_EVENT, handler);
  });
});
