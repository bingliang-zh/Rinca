import 'storybook-addon-vis/matcher';
import { withCaptureViewport } from '../scripts/capture-viewport.mjs';
import { page as visPageMatcher } from 'storybook-addon-vis';
import { captureTextRasterFacts } from '../scripts/text-raster.mjs';
import { browser, frame, one, settleTerminal } from './acceptance';

type Cdp = { send(method: string, params: Record<string, unknown>): Promise<unknown> };
type Shot = { screenshot(options: { type?: 'png' | 'jpeg'; animations?: 'disabled' | 'allow' }): Promise<unknown> };
type BufferLike = { toString(encoding: string): string };
type Review = (filename: string, facts: ReturnType<typeof captureTextRasterFacts>) => Promise<boolean>;

type Resize = (w: number, h: number) => Promise<{ width: number; height: number }>;
const pixelOptions = (width: number, height: number) => ({
  failureThreshold: Math.min(32, Math.max(16, Math.round(width * height * 0.00002))),
  failureThresholdType: 'pixel' as const,
  diffOptions: { threshold: 0.1, includeAA: false },
  animations: 'disabled' as const,
});

export async function visPage(snapshotKey: string, width: number, height: number) {
  const { page, commands, cdp } = await browser();
  const resize = (commands as unknown as { prepareViewport: Resize }).prepareViewport;
  const inner = [innerWidth, innerHeight] as const;
  const scroll = [scrollX, scrollY] as const;
  const previous = await resize(width, height);
  try {
    await page.viewport(width, height);
    window.scrollTo(0, 0);
    await (await cdp() as unknown as Cdp).send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1, buttons: 0 });
    await document.fonts.ready;
    await frame();
    await visPageMatcher.toMatchImageSnapshot({ snapshotKey, ...pixelOptions(width, height) });
  } finally {
    await resize(previous.width, previous.height);
    await page.viewport(...inner);
    window.scrollTo(...scroll);
  }
}

export async function visShot(selector: string | HTMLElement | SVGElement, snapshotKey: string, keepPointer = false,
  mask: string[] = []): Promise<void> {
  const target = typeof selector === 'string' ? one(selector) : selector;
  const { commands } = await browser();
  const scale = Number(window.frameElement?.parentElement?.dataset.scale ?? 1);
  const resize = (commands as unknown as { prepareViewport: Resize }).prepareViewport;
  await document.fonts.ready;
  await withCaptureViewport({ width: innerWidth, height: innerHeight, scale }, target.getBoundingClientRect().height,
    resize, () => captureElement(target, snapshotKey, keepPointer, mask));
}

async function captureElement(target: Element, snapshotKey: string, keepPointer: boolean, mask: string[]) {
  const { expect } = await import('storybook/test');
  const { page, commands, cdp } = await browser();
  if (!keepPointer) {
    const client = (await cdp()) as unknown as Cdp;
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1278, y: 798, buttons: 0 });
  }
  const shoot = async () => String((await (page.elementLocator(target) as unknown as Shot)
    .screenshot({ type: 'png', animations: 'disabled' }) as unknown as BufferLike).toString('base64'));
  await document.fonts.ready;
  await settleTerminal();
  await frame();
  await new Promise<void>(resolve => setTimeout(resolve, 150));
  let image = await shoot();
  for (let pass = 0; pass < 10; pass += 1) {
    await frame();
    const next = await shoot();
    if (image === next) break;
    image = next;
  }
  const review = (commands as unknown as { reviewTextRaster: Review }).reviewTextRaster;
  const recording = import.meta.env.VITE_STORYBOOK_RECORD_TEXT_RASTER === '1';
  try {
    await expect(target).toMatchImageSnapshot({
      snapshotKey,
      ...(mask.length ? { mask } : {}),
      ...pixelOptions(target.getBoundingClientRect().width, target.getBoundingClientRect().height),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const expected = message.match(/^Expected:\s+.*\/([\w.-]+\.png)$/m)?.[1];
    if (!mask.length && expected && /Snapshot `[^`]+` mismatched/.test(message)
      && await review(expected, captureTextRasterFacts(target))) {
      console.log(`vis ${expected}: accepted text rasterization; raw pixel diff retained`);
      return;
    }
    throw error;
  }
  if (recording && !mask.length) {
    const { TestRunner } = await import('vitest');
    const story = TestRunner.getCurrentTest()?.name.trim().replace(/[^a-z0-9]/gi, '-').toLowerCase();
    if (story) await review(`${story}-${snapshotKey}.png`, captureTextRasterFacts(target));
  }
}
