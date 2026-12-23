import 'storybook-addon-vis/matcher';
import { captureTextRasterFacts } from '../scripts/text-raster.mjs';
import { browser, frame, one, settleTerminal } from './acceptance';

type Cdp = { send(method: string, params: Record<string, unknown>): Promise<unknown> };
type Shot = { screenshot(options: { type?: 'png' | 'jpeg'; animations?: 'disabled' | 'allow' }): Promise<unknown> };
type BufferLike = { toString(encoding: string): string };
type Review = (filename: string, facts: ReturnType<typeof captureTextRasterFacts>) => Promise<boolean>;

export async function visShot(selector: string | HTMLElement | SVGElement, snapshotKey: string, keepPointer = false,
  mask: string[] = []): Promise<void> {
  const { expect } = await import('storybook/test');
  const target = typeof selector === 'string' ? one(selector) : selector;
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
      snapshotKey, animations: 'disabled',
      createMissingBaseline: import.meta.env.VITE_VIS_CREATE === '1',
      ...(mask.length ? { mask } : {}),
      failureThreshold: Math.min(32, Math.max(16, Math.round(
        target.getBoundingClientRect().width * target.getBoundingClientRect().height * 0.00002))),
      failureThresholdType: 'pixel',
      diffOptions: { threshold: 0.1, includeAA: false },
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
