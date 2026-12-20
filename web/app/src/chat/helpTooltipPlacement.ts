/**
 * Placement logic for "?" help tooltips inside the chat transcript
 * (TurnSources / TurnMetrics / FieldHelp).
 *
 * The tooltip is absolutely positioned inside the `?` chip's wrapper, but
 * the transcript (`.chat-messages`, overflow-y: auto) clips it, so a static
 * "open down, hug the chip's right edge" rule clips icons near the frame edge.
 * Instead, on hover/focus we measure the chip, the clipping container and the
 * tooltip itself, then pick the vertical direction (above/below) and the
 * horizontal alignment (extend right of the chip / left of the chip) that fits.
 *
 * `decideTooltipPlacement` is pure on purpose: it takes plain rects/sizes so
 * it is unit-testable without a DOM.
 */

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TipSize {
  width: number;
  height: number;
}

export type TipVertical = 'top' | 'bottom';
export type TipHorizontal = 'left' | 'right';

export interface TooltipPlacement {
  /** 'top' opens the tooltip above the chip, 'bottom' below it. */
  vertical: TipVertical;
  /**
   * 'left' aligns the tooltip's LEFT edge with the chip (it extends right);
   * 'right' aligns the tooltip's RIGHT edge with the chip (it extends left).
   */
  horizontal: TipHorizontal;
}

const GAP = 9;

/**
 * Choose where the tooltip opens:
 * - Vertical: prefer above when it fully fits above the chip, otherwise the
 *   side with more headroom (bottom is the fallback habit).
 * - Horizontal: extend toward the side where the full tooltip width fits;
 *   when both/neither fit, pick the side with less overflow.
 */
export function decideTooltipPlacement(
  wrapRect: Rect,
  clipRect: Rect,
  tip: TipSize,
  gap: number = GAP,
): TooltipPlacement {
  const roomAbove = wrapRect.top - clipRect.top;
  const roomBelow = clipRect.bottom - wrapRect.bottom;
  const vertical: TipVertical =
    roomAbove >= tip.height + gap ? 'top' : roomBelow >= roomAbove ? 'bottom' : 'top';

  // The chip's left edge as anchor: the tooltip spans [wrap.left, wrap.left + w]
  // when extending right, [wrap.right - w, wrap.right] when extending left.
  const fitsExtendingRight = clipRect.right - wrapRect.left >= tip.width;
  const fitsExtendingLeft = wrapRect.right - clipRect.left >= tip.width;
  let horizontal: TipHorizontal;
  if (fitsExtendingRight && fitsExtendingLeft) {
    horizontal = 'left'; // both fit: mirror the chip, keep the tooltip on the
  } else if (fitsExtendingRight) {
    horizontal = 'left'; // only right side has room
  } else if (fitsExtendingLeft) {
    horizontal = 'right'; // only left side has room
  } else {
    const overflowRight = tip.width - (clipRect.right - wrapRect.left);
    const overflowLeft = tip.width - (wrapRect.right - clipRect.left);
    horizontal = overflowRight <= overflowLeft ? 'left' : 'right';
  }
  return { vertical, horizontal };
}

/**
 * Wrapper-relative offsets for a chosen placement. All four position props
 * are returned (inactive axis pinned to 'auto') so the inline style fully
 * overrides the baseline CSS (top: calc(100% + 9px); right: 0) — CSS
 * over-constraint resolution would otherwise silently drop the inline
 * `bottom` while the baseline `top` still wins.
 *
 * The vertical offset is the nominal chip-hugging distance clamped by the
 * headroom the chip has toward the clip edge in the chosen direction: when
 * the tooltip does not fit, the offset is pushed so the tooltip's box ends
 * flush with that clip edge and stays fully inside the frame (it may then
 * overlap the chip, which is fine — the wrap's :hover keeps it open). The
 * offset can go negative in that case; that is valid CSS and simply means
 * "reach past the wrapper's edge".
 */
export function placementToCssOffsets(
  placement: TooltipPlacement,
  wrapRect: Rect,
  clipRect: Rect,
  tipHeight: number,
  gap: number = GAP,
): { top: string; bottom: string; left: string; right: string } {
  const wrapHeight = wrapRect.bottom - wrapRect.top;
  const vertical = placement.vertical === 'bottom'
    ? {
        // CSS `top` measured from the wrapper's top edge.
        top: `${Math.min(wrapHeight + gap, clipRect.bottom - tipHeight - wrapRect.top)}px`,
        bottom: 'auto',
      }
    : {
        top: 'auto',
        // CSS `bottom` measured from the wrapper's bottom edge.
        bottom: `${Math.min(wrapHeight + gap, wrapRect.bottom - tipHeight - clipRect.top)}px`,
      };
  const horizontal = placement.horizontal === 'left'
    ? { left: '0px', right: 'auto' }
    : { left: 'auto', right: '0px' };
  return { ...vertical, ...horizontal };
}
