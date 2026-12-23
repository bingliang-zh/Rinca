import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { captureTextRasterFacts } from '../scripts/text-raster.mjs';

test('transparent inline whitespace can split without changing the paint facts', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>
      #capture { font: 16px monospace; white-space: pre; }
      span { display: inline-block; width: 1ch; }
      .prompt { width: 2ch; }
      .cursor { background: white; }
      </style><div id="capture"><span class="prompt">&gt; </span><span class="cursor"> </span></div>`);
    const capture = page.locator('#capture');
    const before = await capture.evaluate(captureTextRasterFacts);
    await capture.evaluate(el => { el.innerHTML = '<span>&gt;</span><span> </span><span class="cursor"> </span>'; });
    assert.deepEqual(await capture.evaluate(captureTextRasterFacts), before);
    await capture.evaluate(el => { el.innerHTML = '<span class="prompt">&gt;/</span><span class="cursor"> </span>'; });
    const command = await capture.evaluate(captureTextRasterFacts);
    await capture.evaluate(el => { el.innerHTML = '<span>&gt;</span><span>/</span><span class="cursor"> </span>'; });
    assert.deepEqual(await capture.evaluate(captureTextRasterFacts), command);
    await capture.locator('span').nth(1).evaluate(el => { el.style.color = 'red'; });
    assert.notDeepEqual((await capture.evaluate(captureTextRasterFacts)).visible, command.visible);
    await capture.evaluate(el => { el.innerHTML = '<span>&gt;</span><span> </span><span class="cursor"> </span>'; });
    await capture.locator('span').first().evaluate(el => { el.textContent = '!'; });
    assert.notDeepEqual((await capture.evaluate(captureTextRasterFacts)).visible, before.visible);
    await capture.locator('span').first().evaluate(el => { el.textContent = '>'; });
    await capture.locator('.cursor').evaluate(el => { el.style.translate = '2px 0'; });
    assert.notDeepEqual((await capture.evaluate(captureTextRasterFacts)).visible, before.visible);
  } finally {
    await browser.close();
  }
});
