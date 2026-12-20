import { useCallback, useState, type MouseEvent } from 'react';
import styles from './ChartTip.module.css';

/**
 * Instant chart hover pop-out (DESIGN §8): the shared hover tip for all
 * chart shapes. The first pointer event over a shape shows a fixed-position
 * layer at the cursor (no native-SVG title delay, no fade) and it follows
 * the cursor until the shape is left.
 */
export interface ChartTipData {
  lines: string[];
  x: number;
  y: number;
}

/** Tip state + per-shape pointer handlers for one chart. */
export function useChartTip() {
  const [tip, setTip] = useState<ChartTipData | null>(null);

  // Fresh handler set for one shape; `lines` are its pop-out rows.
  const handlers = useCallback((lines: string[]) => ({
    onMouseEnter: (e: MouseEvent) => setTip({ lines, x: e.clientX, y: e.clientY }),
    onMouseMove: (e: MouseEvent) => setTip((t) => (t ? { lines, x: e.clientX, y: e.clientY } : t)),
    onMouseLeave: () => setTip(null),
  }), []);

  return { tip, handlers };
}

/** Fixed-position pop-out layer; renders nothing while no shape is hovered. */
export function ChartTipLayer({ tip }: { tip: ChartTipData | null }) {
  if (!tip) return null;
  const viewport = typeof window === 'undefined' ? 1024 : window.innerWidth;
  // 14px cursor offset, clamped so the box never leaves the viewport right edge.
  const left = Math.max(8, Math.min(tip.x + 14, viewport - 250));
  return (
    <div className={styles.tip} role="tooltip" style={{ left: `${left}px`, top: `${tip.y + 14}px` }}>
      {tip.lines.map((line, i) => (
        <div key={i} className={styles.line}>{line}</div>
      ))}
    </div>
  );
}
