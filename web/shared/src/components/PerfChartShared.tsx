import styles from './ChartFrame.module.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Shared pixel-exact performance-chart frame metrics. */
export const PERF_PAD_TOP = 10;
export const PERF_PAD_BOTTOM = 10;
export const PERF_TICKS = 4;

export interface PerfPlotSize {
  w: number;
  h: number;
}

/**
 * Measure the plot box only when its parent frame is visible. The observer is
 * held across remounts of the plot node so a final detached measurement cannot
 * permanently zero the size.
 */
export function usePerfPlotSize(frameVisible: boolean) {
  const plotRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<PerfPlotSize | null>(null);
  const observerRef = useRef<{ el: Element | null; observer: ResizeObserver } | null>(null);

  useLayoutEffect(() => {
    const bound = observerRef.current;
    if (!frameVisible) {
      if (bound) {
        bound.observer.disconnect();
        bound.el = null;
      }
      setSize(null);
      return;
    }
    const el = plotRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let b = bound;
    if (!b) {
      b = {
        el: null,
        observer: new ResizeObserver(() => {
          const cur = observerRef.current;
          if (cur?.el) setSize({ w: cur.el.clientWidth, h: cur.el.clientHeight });
        }),
      };
      observerRef.current = b;
    }
    if (b.el !== el) {
      b.observer.disconnect();
      b.el = el;
      b.observer.observe(el);
    }
    setSize({ w: el.clientWidth, h: el.clientHeight });
  }, [frameVisible]);

  useEffect(
    () => () => observerRef.current?.observer.disconnect(),
    [],
  );

  return { plotRef, size };
}

export interface PerfChartLegendProps {
  models: string[];
  colorFor: (model: string) => string;
  labelFor?: (model: string) => string;
}

export function PerfChartLegend({ models, colorFor, labelFor = (model) => model }: PerfChartLegendProps) {
  return (
    <div className={styles.legend} data-chart-legend>
      {models.map((model) => (
        <span key={model} className={styles.item}>
          <span className={styles.swatch} style={{ background: colorFor(model) }} />
          {labelFor(model)}
        </span>
      ))}
    </div>
  );
}
