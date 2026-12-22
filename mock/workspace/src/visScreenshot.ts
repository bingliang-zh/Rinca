import 'storybook-addon-vis/matcher';
import { browser, frame, one, settleTerminal } from './acceptance';

/* Golden images are served by the vitest dev server so the browser-side
   tolerant compare can read them without node access. The pixel suite only
   runs in the Linux container, so the linux baseline tree is the only one. */
const goldenUrls = import.meta.glob('../__visual__/linux/__baselines__/**/*.png',
  { eager: true, query: '?url', import: 'default' }) as Record<string, string>;

/* ±1px neighborhood-tolerant pixel count.

   Chromium's text rasterizer can shift a glyph run by a whole pixel between
   loads (same platform, same version: crbug 919955 admits raster output is
   not byte-reproducible). A strict per-pixel gate turns that host jitter
   into thousands of false failures on terminal captures, while real
   regressions (added/removed lines, wrong glyphs, style changes) leave
   pixels that no ±1 neighborhood can re-match. Count a strict-mismatch
   pixel only when the other image has no matching pixel within ±1px, in
   either direction; measured jitter (whole-line shifts) drops to zero and
   genuine content changes stay orders of magnitude above the gate. */
async function tolerantDiff(actual: Uint8Array, baseline: Uint8Array): Promise<{ tolerant: number; strict: number } | null> {
  const [a, b] = await Promise.all([
    createImageBitmap(new Blob([actual as BlobPart], { type: 'image/png' })),
    createImageBitmap(new Blob([baseline as BlobPart], { type: 'image/png' })),
  ]);
  if (a.width !== b.width || a.height !== b.height) { await a.close(); await b.close(); return null; }
  const canvas = new OffscreenCanvas(a.width, a.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const pixels = (bitmap: ImageBitmap) => { ctx.clearRect(0, 0, a.width, a.height); ctx.drawImage(bitmap, 0, 0); return ctx.getImageData(0, 0, a.width, a.height).data; };
  const ad = pixels(a), bd = pixels(b);
  await a.close(); await b.close();
  const { width: w, height: h } = a;
  const close = (da: Uint8ClampedArray, ia: number, db: Uint8ClampedArray, ib: number) =>
    Math.abs(da[ia] - db[ib]) + Math.abs(da[ia + 1] - db[ib + 1]) + Math.abs(da[ia + 2] - db[ib + 2]) <= 40;
  let strict = 0;
  const mismatches: number[] = [];
  for (let i = 0; i < ad.length; i += 4) if (!close(ad, i, bd, i)) { strict += 1; mismatches.push(i / 4); }
  const near = (px: number, from: Uint8ClampedArray, to: Uint8ClampedArray) => {
    const x = px % w, y = (px / w) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x2 = x + dx, y2 = y + dy;
      if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) continue;
      if (close(from, (y * w + x) * 4, to, (y2 * w + x2) * 4)) return true;
    }
    return false;
  };
  let tolerant = 0;
  for (const px of mismatches) if (!near(px, ad, bd) && !near(px, bd, ad)) tolerant += 1;
  return { tolerant, strict };
}


/* Vitest exposes the Playwright session, locator, and buffer through minimal
   interfaces, so the few members used here are named instead. */
type Cdp = { send(method: string, params: Record<string, unknown>): Promise<unknown> };
type Shot = { screenshot(options: { type?: 'png' | 'jpeg'; animations?: 'disabled' | 'allow' }): Promise<unknown> };
type BufferLike = { toString(encoding: string): string };

/* Compare a capture with its tracked golden image. The tolerance covers only
   the sub-level antialiasing of the first glyph raster; layout regressions are
   far larger than it and still fail the run. Cross-story input state (focus,
   selection, scroll) is reset before each story by .storybook/vis.setup.js;
   a focus or hover state visible here comes from this story's own play(). */
export async function visShot(selector: string | HTMLElement | SVGElement, snapshotKey: string, keepPointer = false,
  mask: string[] = []): Promise<void> {
  const { expect } = await import('storybook/test');
  const target = typeof selector === 'string' ? one(selector) : selector;
  const { page } = await browser();
  // A previous drag can leave the pointer over the next story's session row.
  // Park it outside the captured workspace unless this is a hover capture.
  if (!keepPointer) {
    const client = (await (await browser()).cdp()) as unknown as Cdp;
    // `-1, -1` is clamped into the viewport by Chromium on some builds, which
    // parks the pointer over whatever sits in the top-left corner (a drag
    // handle, a lane header) and paints its hover ring into the capture.
    // Park in the bottom-right instead: no capture target draws hover there.
    // A coordinate past the right/bottom edge clamps to the viewport corner,
    // so one pair of numbers parks correctly at any story viewport.
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1278, y: 798, buttons: 0 });
  }
  /* Prime with the same options the matcher uses so both rasters freeze
     animations identically. */
  const shoot = async () => String((await (page.elementLocator(target) as unknown as Shot)
    .screenshot({ type: 'png', animations: 'disabled' }) as unknown as BufferLike).toString('base64'));
  /* Rasterize until the image holds still: the first paint of a freshly
     mounted story can rasterize glyph antialiasing one level off, and xterm or
     a chart can repaint right after the last animation frame. A quiet window
     before the loop covers the late repaint; the loop itself must stay at two
     identical shots, because a blinking canvas cursor never settles. */
  await document.fonts.ready;
  await settleTerminal();
  await frame();
  await new Promise<void>(resolve => setTimeout(resolve, 150));
  let previous = await shoot();
  for (let pass = 0; pass < 10; pass += 1) {
    await frame();
    const next = await shoot();
    if (previous === next) break;
    previous = next;
  }
  try {
    await expect(target).toMatchImageSnapshot({
      snapshotKey,
      animations: 'disabled',
      // New baselines are written explicitly (VITE_VIS_CREATE=1) and reviewed as
      // images before they are committed; ordinary runs never create them.
      createMissingBaseline: import.meta.env.VITE_VIS_CREATE === '1',
      ...(mask.length ? { mask } : {}),
      // Count only perceptible differences: pixelmatch's default color-distance
      // gate plus its anti-aliasing detector absorb the sub-level rasterizer
      // jitter that Chromium emits even between identical runs. The budget is
      // area-scaled (noise grows with the number of glyph edges) and capped
      // (32 perceptible pixels anywhere is already a visible regression), so
      // small captures stay near-zero-tolerance instead of inheriting a fixed
      // allowance scaled for full-page shots. Calibrated from per-story diff
      // distributions measured over full suite runs.
      failureThreshold: Math.min(32, Math.max(16, Math.round(
        target.getBoundingClientRect().width * target.getBoundingClientRect().height * 0.00002))),
      failureThresholdType: 'pixel',
      diffOptions: { threshold: 0.1, includeAA: false },
    });
  } catch (strictError) {
    /* Strict comparison failed. Rasterizer line-shift jitter is documented
       Chromium behavior (see tolerantDiff); retry with ±1px tolerance before
       failing, and keep the strict error unless the tolerant count clears
       the same gate. */
    const gate = Math.min(32, Math.max(16, Math.round(
      target.getBoundingClientRect().width * target.getBoundingClientRect().height * 0.00002)));
    const golden = Object.entries(goldenUrls).find(([path]) => path.endsWith(`/${snapshotKey}.png`))?.[1];
    const actualBuffer = previous.startsWith('base64:') ? previous.slice(7) : previous;
    if (golden) {
      const bytes = new Uint8Array(await (await fetch(actualBuffer.startsWith('data:')
        ? actualBuffer : `data:image/png;base64,${actualBuffer}`)).arrayBuffer());
      const response = await fetch(golden);
      if (response.ok) {
        const result = await tolerantDiff(bytes, new Uint8Array(await response.arrayBuffer()));
        if (result && result.tolerant <= gate) {
          console.log(`vis ${snapshotKey}: strict ${result.strict} → ±1px-tolerant ${result.tolerant} (gate ${gate}); rasterizer line-shift jitter accepted`);
          return;
        }
        if (result) console.log(`vis ${snapshotKey}: ±1px-tolerant ${result.tolerant} still exceeds gate ${gate}`);
      }
    }
    throw strictError;
  }
}
