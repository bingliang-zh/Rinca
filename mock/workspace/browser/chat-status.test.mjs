import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { storybookPreview } from './storybook-preview.mjs';

test('Rich Chat shows usage before the model and prioritizes activity and model on narrow panes', async () => {
  const base = await storybookPreview();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 600 } });
    await page.goto(`${base}/iframe.html?id=app-fleet-chat-status-bar--working-with-usage&viewMode=story`);
    const bar = page.getByRole('status').filter({ hasText: 'working… 0:05' });
    const activity = bar.getByText('working… 0:05');
    const usage = bar.getByText(/↑225k ↓42k R9\.4M 10\.5%\/1M/);
    const model = bar.getByText('GLM-5.3-Flash-EXL3 / high');
    await usage.waitFor();
    const [wideActivity, wideUsage, wideModel] = await Promise.all([activity, usage, model].map(el => el.boundingBox()));
    assert.equal(wideUsage.y, wideModel.y);
    assert.ok(wideModel.x - (wideUsage.x + wideUsage.width) >= 16);
    assert.ok(wideUsage.x + wideUsage.width / 2 > 360);
    await page.setViewportSize({ width: 320, height: 600 });
    const [narrowActivity, narrowUsage, narrowModel] = await Promise.all([activity, usage, model].map(el => el.boundingBox()));
    assert.equal(narrowActivity.width, wideActivity.width);
    assert.equal(narrowModel.width, wideModel.width);
    assert.equal(narrowActivity.y, narrowModel.y);
    assert.ok(narrowUsage.width < wideUsage.width);
  } finally { await browser.close(); }
});
