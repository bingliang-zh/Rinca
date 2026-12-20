import { describe, expect, it } from 'vitest';
import { decideTooltipPlacement, placementToCssOffsets, type Rect } from './helpTooltipPlacement';

const CLIP: Rect = { left: 100, top: 100, right: 900, bottom: 700 }; // 800x600 transcript
const TIP = { width: 320, height: 200 };

/** Chip 20x20 whose top-left corner sits at (x, y). */
const chip = (x: number, y: number): Rect => ({ left: x, top: y, right: x + 20, bottom: y + 20 });

describe('decideTooltipPlacement', () => {
  it('opens above the chip when the tooltip fully fits above', () => {
    const wrap = chip(400, 400); // 300px of headroom above inside the clip
    expect(decideTooltipPlacement(wrap, CLIP, TIP).vertical).toBe('top');
  });

  it('falls back to below when there is no room above (first turn in empty chat)', () => {
    const wrap = chip(400, 110); // 10px above
    expect(decideTooltipPlacement(wrap, CLIP, TIP).vertical).toBe('bottom');
  });

  it('picks the vertical side with more headroom when neither fits', () => {
    const clip: Rect = { left: 0, top: 0, right: 100, bottom: 300 }; // 300 tall
    // chip mid-transcript: 80 above, 170 below -> below
    expect(decideTooltipPlacement(chip(20, 100), clip, TIP).vertical).toBe('bottom');
    // chip low: 200 above, 40 below -> above
    expect(decideTooltipPlacement(chip(20, 250), clip, TIP).vertical).toBe('top');
  });

  it('extends right of the chip when the left side is clipped (assistant chip near frame left)', () => {
    const wrap = chip(115, 200); // only 15px left of the chip, 765px right
    expect(decideTooltipPlacement(wrap, CLIP, TIP).horizontal).toBe('left');
  });

  it('extends left of the chip when only the left side has room', () => {
    const wrap = chip(850, 200); // 730px left, 30px right
    expect(decideTooltipPlacement(wrap, CLIP, TIP).horizontal).toBe('right');
  });

  it('prefers extending right when both sides fit', () => {
    const wrap = chip(500, 200);
    expect(decideTooltipPlacement(wrap, CLIP, TIP).horizontal).toBe('left');
  });

  it('minimizes overflow when the tooltip is wider than the whole clip', () => {
    const clip: Rect = { left: 8, top: 0, right: 372, bottom: 500 }; // 364 wide
    const wideTip = { ...TIP, width: 380 }; // wider than any single side
    // chip near the left edge: extending right overflows by 38, left by 338 -> right
    expect(decideTooltipPlacement(chip(30, 100), clip, wideTip).horizontal).toBe('left');
    // chip near the right edge: right overflows by 338, left by 38 -> left
    expect(decideTooltipPlacement(chip(330, 100), clip, wideTip).horizontal).toBe('right');
  });
});

describe('placementToCssOffsets', () => {
  it('maps a fitting placement to the nominal chip-hugging offsets', () => {
    const above = chip(400, 400); // 300px of headroom above inside CLIP
    expect(placementToCssOffsets({ vertical: 'top', horizontal: 'right' }, above, CLIP, TIP.height)).toEqual({
      top: 'auto', bottom: '29px', left: 'auto', right: '0px',
    });
    const below = chip(400, 420); // 260px of headroom below
    expect(placementToCssOffsets({ vertical: 'bottom', horizontal: 'left' }, below, CLIP, TIP.height)).toEqual({
      top: '29px', bottom: 'auto', left: '0px', right: 'auto',
    });
  });

  it('pins the tooltip flush with the clip bottom when it does not fit below', () => {
    const clip: Rect = { left: 0, top: 0, right: 400, bottom: 350 }; // 350 tall
    // chip low-ish: 150 headroom above, 180 below -> 'bottom' is chosen,
    // but 180 + gap < 200, so the box is pushed up to end at the clip edge
    // (fully inside the frame, covering the chip).
    const low = chip(20, 150);
    expect(decideTooltipPlacement(low, clip, TIP).vertical).toBe('bottom');
    expect(placementToCssOffsets({ vertical: 'bottom', horizontal: 'left' }, low, clip, TIP.height)).toEqual({
      top: '0px', bottom: 'auto', left: '0px', right: 'auto', // 350 - 200 - 150 = 0
    });
  });

  it('pins the tooltip flush with the clip top when it does not fit above', () => {
    const clip: Rect = { left: 0, top: 0, right: 400, bottom: 350 };
    // chip high-ish: 170 headroom above, 160 below -> 'top' is chosen,
    // but 170 + gap < 200, so the box is pushed down to start at the clip
    // edge; the negative offset is valid CSS ("reach past the wrapper").
    const high = chip(20, 170);
    expect(decideTooltipPlacement(high, clip, TIP).vertical).toBe('top');
    expect(placementToCssOffsets({ vertical: 'top', horizontal: 'left' }, high, clip, TIP.height)).toEqual({
      top: 'auto', bottom: '-10px', left: '0px', right: 'auto', // 190 - 200 - 0
    });
  });
});
