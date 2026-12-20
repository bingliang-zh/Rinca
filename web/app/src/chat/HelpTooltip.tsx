import { useId, useRef, type CSSProperties, type ReactNode } from 'react';
import { decideTooltipPlacement, placementToCssOffsets, type Rect, type TipSize } from './helpTooltipPlacement';

/**
 * The chat variant of the usage-card "?" help tooltip: looks identical, but
 * decides its own placement on hover/focus so the popup never gets clipped
 * by the transcript's scroll container (.chat-messages, overflow-y: auto).
 *
 * Visibility stays CSS-driven (the usual :hover / :focus-visible rules); this
 * component only re-positions the already-rendered tooltip, which means there
 * is no open-state to fall out of sync and no accessibility behaviour to
 * re-implement.
 */
export function HelpTooltip({
  label,
  tooltipClassName,
  children,
}: {
  /** aria-label for the ? button (visible tooltip text varies, so name it). */
  label: string;
  /** Extra class for the tooltip element (e.g. chat-sources-tooltip). */
  tooltipClassName?: string;
  children: ReactNode;
}) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const tipId = useId();

  function position(): void {
    const wrap = wrapRef.current;
    const tip = tipRef.current;
    if (!wrap || !tip || typeof window === 'undefined') return;
    // Measure first; the tooltip is absolutely positioned with
    // visibility:hidden while closed, so its layout box is already final.
    const wrapRect = wrap.getBoundingClientRect();
    let clip: Rect | null = null;
    let node: HTMLElement | null = wrap.parentElement;
    while (node) {
      const overflowY = node.ownerDocument?.defaultView
        ? getComputedStyle(node).overflowY
        : 'visible';
      if (overflowY === 'auto' || overflowY === 'scroll' || (overflowY === 'hidden' && node !== node.ownerDocument.body)) {
        clip = node.getBoundingClientRect();
        break;
      }
      node = node.parentElement;
    }
    if (!clip) clip = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const tipRect: TipSize = {
      width: tip.getBoundingClientRect().width,
      height: tip.getBoundingClientRect().height,
    };
    const placement = decideTooltipPlacement(wrapRect, clip, tipRect);
    const offsets = placementToCssOffsets(placement, wrapRect, clip, tipRect.height);
    const style: CSSProperties = {};
    for (const [prop, value] of Object.entries(offsets)) {
      (style as Record<string, string | undefined>)[prop] = value;
    }
    tip.style.cssText = Object.entries(style)
      .map(([prop, value]) => `${prop}: ${value}`)
      .join('; ') + ';';
  }

  return (
    <span
      ref={wrapRef}
      className="usage-card-help-wrap"
      onMouseEnter={position}
      onMouseLeave={() => { /* CSS hides it; no state to clear */ }}
    >
      <button
        type="button"
        className="usage-card-help"
        aria-label={label}
        aria-describedby={tipId}
        onFocus={position}
      >?</button>
      <span
        ref={tipRef}
        id={tipId}
        className={tooltipClassName ? `usage-card-help-tooltip ${tooltipClassName}` : 'usage-card-help-tooltip'}
        role="tooltip"
      >
        {children}
      </span>
    </span>
  );
}
