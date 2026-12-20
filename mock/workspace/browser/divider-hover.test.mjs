import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { storybookPreview } from './storybook-preview.mjs';

test('Fleet dividers hover and show resize cursors on both sides of the 1px stroke', async () => {
  const base = await storybookPreview();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${base}/iframe.html?id=app-fleet-layout--divider-hover&viewMode=story`);
    for (const { name, columns, cursor } of [
      { name: 'Resize columns', columns: true, cursor: 'col-resize' },
      { name: 'Resize rows', columns: false, cursor: 'row-resize' },
    ]) {
      if (!columns) await page.getByRole('button', { name: 'Maria', exact: true }).click();
      const divider = page.getByRole('separator', { name });
      const { x, y, width, height } = await divider.boundingBox();
      assert.equal(columns ? width : height, 1);
      const idleColor = await divider.evaluate(el => getComputedStyle(el).backgroundColor);
      for (const offset of [-1.5, 1.5]) {
        const point = { x: x + width / 2 + (columns ? offset : 0), y: y + height / 2 + (columns ? 0 : offset) };
        await page.mouse.move(point.x, point.y);
        const hovered = await divider.evaluate((el, p) => ({
          hit: document.elementFromPoint(p.x, p.y) === el,
          color: getComputedStyle(el).backgroundColor,
          cursor: getComputedStyle(document.elementFromPoint(p.x, p.y)).cursor,
        }), point);
        assert.equal(hovered.hit, true, `${name} must capture hover at offset ${offset}`);
        assert.equal(hovered.cursor, cursor);
        assert.notEqual(hovered.color, idleColor);
      }
      await page.mouse.move(0, 0);
      assert.equal(await divider.evaluate(el => getComputedStyle(el).backgroundColor), idleColor);
    }
  } finally { await browser.close(); }
});

test('resizing then selecting the lower-left pane leaves the upper divider at rest', async () => {
  const base = await storybookPreview();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${base}/iframe.html?id=app-fleet-layout--lower-left-pane-focus&viewMode=story`);
    const panes = page.locator('[data-pane]');
    const lowerLeft = panes.nth(1);
    await panes.nth(2).waitFor();
    const divider = page.getByRole('separator', { name: 'Resize columns' });
    const idleColor = await divider.evaluate(el => getComputedStyle(el).backgroundColor);
    const { x, y } = await divider.boundingBox();
    await page.mouse.move(x + 0.5, y + 40);
    await page.mouse.down();
    await page.mouse.move(x + 32, y + 40);
    await page.mouse.up();
    assert.ok((await divider.boundingBox()).x > x);
    await lowerLeft.click({ position: { x: 12, y: 90 } });
    const frame = await page.locator('[data-pane-frame]').boundingBox();
    assert.equal(frame.y, (await lowerLeft.boundingBox()).y);
    assert.equal(await divider.evaluate(el => getComputedStyle(el).backgroundColor), idleColor);
  } finally { await browser.close(); }
});
