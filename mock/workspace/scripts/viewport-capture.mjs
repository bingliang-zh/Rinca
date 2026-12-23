import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureTextRasterFacts } from './text-raster.mjs';
import { checkTextRaster, needsTextRasterFacts } from './text-raster-gate.mjs';

const watches = new WeakMap();
export function watchStory({ page }) {
  const errors = [];
  const onError = error => errors.push(error.message);
  const onConsole = message => { if (message.type() === 'error') errors.push(message.text()); };
  page.on('pageerror', onError);
  page.on('console', onConsole);
  watches.set(page, () => {
    page.off('pageerror', onError);
    page.off('console', onConsole);
    if (errors.length) throw new Error(errors.join('; '));
  });
}

export function finishStory({ page }) {
  const finish = watches.get(page);
  watches.delete(page);
  finish?.();
}

// Browser commands receive the Playwright context before the caller's arguments.
// Resize the outer window first: otherwise Vitest scales the tester iframe to fit.
export async function prepareViewport({ page }, width, height) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width, height });
  return previous;
}

export async function saveViewport({ page, frame }, id) {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Invalid story id: ${id}`);
  const tester = await frame();
  const bounds = await (await tester.frameElement()).boundingBox();
  const size = page.viewportSize();
  if (!bounds || bounds.x || bounds.y || bounds.width !== size.width || bounds.height !== size.height) {
    throw new Error(`${id}: tester ${JSON.stringify(bounds)} does not fill ${JSON.stringify(size)}`);
  }
  await page.mouse.move(-1, -1);
  await tester.evaluate(() => document.fonts.ready.then(() => undefined));
  const shoot = () => page.screenshot({ animations: 'disabled' });
  let image = await shoot();
  for (let pass = 0; pass < 8; pass++) {
    const next = await shoot();
    if (image.equals(next)) break;
    image = next;
  }
  const file = `${id}.png`, key = `__page__/${file}`;
  const path = join(process.env.STORYBOOK_PAGE_DIR, file);
  await writeFile(path, image, { flag: 'wx' });
  if (needsTextRasterFacts(key) && await checkTextRaster(key, image, await tester.evaluate(captureTextRasterFacts))) {
    await writeFile(`${path}.accepted`, '');
  }
}
