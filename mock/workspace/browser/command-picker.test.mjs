import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { storybookPreview } from './storybook-preview.mjs';

test('Rich Chat command pickers remain bounded and locally scrollable', async () => {
  const base = await storybookPreview();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    for (const height of [480, 160]) {
      // Skip the story's play function; this test drives the picker itself.
      await page.goto(`${base}/iframe.html?id=app-fleet-chat-model-picker--long-model-list&viewMode=story&embed=true&args=height:${height}`);
      const input = page.getByRole('textbox', { name: 'Message' });
      await input.fill('/model');
      const suggestions = page.getByRole('listbox', { name: 'Commands' });
      await suggestions.waitFor();
      assert.equal(await suggestions.evaluate(el => getComputedStyle(el).borderRadius), '0px');
      await input.press('Enter');
      const picker = page.getByRole('group', { name: 'Choose a model' });
      const actions = page.locator('[data-chat-actions]').filter({ has: picker });
      const menu = picker.getByRole('listbox');
      await menu.waitFor();
      assert.equal(await picker.evaluate(el => getComputedStyle(el).borderRadius), '0px');
      const { y: inputTop } = await input.boundingBox();
      const bounds = await actions.evaluate(el => {
        const rect = el.getBoundingClientRect(), area = el.closest('[data-chat-area]').getBoundingClientRect();
        return { height: rect.height, top: rect.top, bottom: rect.bottom, areaTop: area.top,
          scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      });
      assert.ok(bounds.height <= 300 && bounds.top >= bounds.areaTop - 1 && bounds.bottom <= inputTop + 1,
        JSON.stringify({ ...bounds, inputTop }));
      assert.ok(bounds.scrollHeight > bounds.clientHeight);
      await actions.hover();
      await page.mouse.wheel(0, 500);
      const actionsHandle = await actions.elementHandle();
      await page.waitForFunction(el => el.scrollTop > 0, actionsHandle);
      await picker.press('ArrowDown');
      await menu.getByRole('option', { name: /model-02/, selected: true }).waitFor();
      await page.waitForFunction(el => {
        const selected = el.querySelector('[aria-selected="true"]').getBoundingClientRect();
        const frame = el.getBoundingClientRect();
        return selected.top >= frame.top && selected.bottom <= frame.bottom;
      }, actionsHandle);
      await picker.press('Escape');
      await picker.waitFor({ state: 'hidden' });
    }
  } finally { await browser.close(); }
});
