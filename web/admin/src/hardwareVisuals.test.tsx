// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CAPACITY_TONE_BREAKS,
  MemoryPools,
  PieGauge,
  TEMPERATURE_FALLBACK_BANDS,
  TemperatureBar,
  UsageBar,
  temperatureBands,
  percentTone,
  wedgePath,
} from './hardwareVisuals';

afterEach(() => cleanup());

describe('display-only three-tone ramps', () => {
  it('applies capacity breaks to 0-100 percentages', () => {
    expect(CAPACITY_TONE_BREAKS).toEqual({ warn: 70, error: 90 });
    expect(percentTone(0)).toBe('ok');
    expect(percentTone(69.99)).toBe('ok');
    expect(percentTone(70)).toBe('warn');
    expect(percentTone(89.99)).toBe('warn');
    expect(percentTone(90)).toBe('error');
    expect(percentTone(100)).toBe('error');
  });

  it('applies activity breaks (lower warning) to utilization percentages', () => {
    const activity = { warn: 60, error: 85 };
    expect(percentTone(59.99, activity)).toBe('ok');
    expect(percentTone(60, activity)).toBe('warn');
    expect(percentTone(84.99, activity)).toBe('warn');
    expect(percentTone(85, activity)).toBe('error');
  });

  it('never invents a tone for missing or non-finite values', () => {
    expect(percentTone(null)).toBeNull();
    expect(percentTone(undefined)).toBeNull();
    expect(percentTone(Number.NaN)).toBeNull();
    expect(percentTone(-1)).toBe('ok');
  });
});

describe('pie gauge wedge geometry (12 oclock start, clockwise)', () => {
  it('renders a quarter wedge toward 3 o\'clock', () => {
    expect(wedgePath(0.25, 10)).toBe('M 0 0 L 0 -10 A 10 10 0 0 1 10 0 Z');
  });

  it('renders a half wedge with the large-arc flag toward 6 o\'clock', () => {
    expect(wedgePath(0.5, 10)).toBe('M 0 0 L 0 -10 A 10 10 0 0 1 0 10 Z');
    expect(wedgePath(0.51, 10).includes('A 10 10 0 1 1')).toBe(true);
  });

  it('renders a full turn as a disc (two half arcs)', () => {
    expect(wedgePath(1, 10)).toBe('M 0 -10 A 10 10 0 1 1 0 10 A 10 10 0 1 1 0 -10 Z');
  });
});

describe('temperature three-band scale', () => {
  it('uses sensor-provided warning and critical limits', () => {
    const bands = temperatureBands(68, 80, 95);
    expect(bands.tone).toBe('ok');
    expect(bands.domainMax).toBe(105);
    expect(bands.warnFrac).toBeCloseTo(80 / 105);
    expect(bands.errorFrac).toBeCloseTo(95 / 105);
    expect(temperatureBands(85, 80, 95).tone).toBe('warn');
    expect(temperatureBands(95, 80, 95).tone).toBe('error');
  });

  it('extends the scale past a reading that exceeds the error band', () => {
    const bands = temperatureBands(120, null, null);
    expect(bands.tone).toBe('error');
    expect(bands.domainMax).toBe(130);
  });

  it('falls back to the flat display bands only when a limit is missing', () => {
    expect(TEMPERATURE_FALLBACK_BANDS).toEqual({ warn: 70, error: 90 });
    expect(temperatureBands(65, null, null).tone).toBe('ok');
    expect(temperatureBands(70, null, null).tone).toBe('warn');
    expect(temperatureBands(89.99, null, null).tone).toBe('warn');
    expect(temperatureBands(90, null, null).tone).toBe('error');
    // Partial sensor data: only the missing limit falls back.
    expect(temperatureBands(78, null, 95).tone).toBe('warn');
  });

  it('reports no tone with no reading but still exposes a scale', () => {
    const bands = temperatureBands(null, 80, 95);
    expect(bands.tone).toBeNull();
    expect(bands.domainMax).toBe(105);
  });
});

describe('PieGauge', () => {
  it('fills the wedge in the tone color for a readable percentage', () => {
    const { container } = render(<PieGauge percent={90} label="Storage usage" />);
    expect(container.querySelector('.hardware-pie.is-error')).not.toBeNull();
    expect(container.querySelector('.hardware-pie-wedge')).not.toBeNull();
  });

  it('uses the activity ramp when asked', () => {
    const { container } = render(<PieGauge percent={60} activity label="CPU utilization" />);
    expect(container.querySelector('.hardware-pie.is-warn')).not.toBeNull();
  });

  it('renders only the muted track for missing data, never a zero wedge', () => {
    const { container } = render(<PieGauge percent={null} label="CPU utilization" />);
    expect(container.querySelector('.hardware-pie.is-unknown')).not.toBeNull();
    expect(container.querySelector('.hardware-pie-wedge')).toBeNull();
    expect(screen.getByRole('img', { name: 'CPU utilization: no data' })).toBeTruthy();
  });

  it('omits the wedge for an exact zero reading', () => {
    const { container } = render(<PieGauge percent={0} label="GPU utilization" />);
    expect(container.querySelector('.hardware-pie-wedge')).toBeNull();
  });
});

describe('UsageBar and TemperatureBar', () => {
  it('fills the bar to the percentage in the tone color, over a three-tone scale', () => {
    const { container } = render(<UsageBar percent={80} label="System memory" />);
    const bar = container.querySelector('.hardware-bar.is-warn');
    expect(bar).not.toBeNull();
    expect(bar!.querySelector('.hardware-bar-scale')).not.toBeNull();
    const fill = bar!.querySelector('.hardware-bar-fill') as HTMLSpanElement;
    expect(fill.style.width).toBe('80%');
  });

  it('renders an empty scale for missing data, never an invented fill', () => {
    const { container } = render(<UsageBar percent={null} label="Storage usage" />);
    expect(container.querySelector('.hardware-bar.is-unknown')).not.toBeNull();
    expect(container.querySelector('.hardware-bar-fill')).toBeNull();
  });

  it('clamps readings above 100 to a full bar', () => {
    const { container } = render(<UsageBar percent={140} label="Storage usage" />);
    const fill = container.querySelector('.hardware-bar-fill') as HTMLSpanElement;
    expect(fill.style.width).toBe('100%');
  });

  it('places the temperature fill at the reading inside the band scale', () => {
    const { container } = render(
      <TemperatureBar temperatureC={68} warningC={80} criticalC={95} label="Temperature" />,
    );
    const bar = container.querySelector('.hardware-bar.is-ok') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.style.getPropertyValue('--hw-break-warn')).toBe(`${(80 / 105) * 100}%`);
    expect(bar.style.getPropertyValue('--hw-break-error')).toBe(`${(95 / 105) * 100}%`);
  });
});

describe('MemoryPools', () => {
  const caption = () => '4.1 / 8 GiB · 51%';
  const data = { usedBytes: 10, totalBytes: 20, utilizationPercent: 50 };

  it('splits a host-only scope into a Sys row and a dedicated GPU row', () => {
    render(<MemoryPools system={data} unified={null} gpu={data} caption={caption} />);
    expect(screen.getByText('Sys')).toBeTruthy();
    expect(screen.getByText('GPU')).toBeTruthy();
    expect(screen.queryByText('Uni')).toBeNull();
  });

  it('shows a single Uni bar for unified scopes, never split into Sys', () => {
    render(<MemoryPools system={null} unified={data} gpu={null} caption={caption} />);
    expect(screen.getByText('Uni')).toBeTruthy();
    expect(screen.queryByText('Sys')).toBeNull();
    expect(screen.queryByText('GPU')).toBeNull();
  });

  it('keeps Sys, Uni, and GPU as three separate rows for mixed scopes', () => {
    render(<MemoryPools system={data} unified={data} gpu={data} caption={caption} />);
    expect(screen.getByText('Sys')).toBeTruthy();
    expect(screen.getByText('Uni')).toBeTruthy();
    expect(screen.getByText('GPU')).toBeTruthy();
  });

  it('hides the GPU row when no dedicated pool data is usable', () => {
    render(<MemoryPools system={data} unified={null} gpu={null} caption={caption} />);
    expect(screen.getByText('Sys')).toBeTruthy();
    expect(screen.queryByText('GPU')).toBeNull();
  });

  it('keeps the Uni row with an empty bar when the pool has no data', () => {
    const { container } = render(
      <MemoryPools
        system={null}
        unified={{ usedBytes: null, totalBytes: null, utilizationPercent: null }}
        gpu={null}
        caption={(pool) => (pool.utilizationPercent === null ? '—' : '51%')}
      />,
    );
    expect(screen.getByText('Uni')).toBeTruthy();
    expect(container.querySelector('.hardware-bar-fill')).toBeNull();
    expect((container.querySelector('.hardware-pool-value') as HTMLElement).textContent).toBe('—');
  });

  it('falls back to one combined Sys + Uni row when no split pool exists', () => {
    render(
      <MemoryPools system={null} unified={null} gpu={null} fallback={data} caption={caption} />,
    );
    expect(screen.getByText('Sys + Uni')).toBeTruthy();
    expect(screen.queryByText('GPU')).toBeNull();
  });
});
