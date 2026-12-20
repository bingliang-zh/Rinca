import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { storybookPreview } from './storybook-preview.mjs';

/** Distinct visual line boxes of an element's text, measured in real
    Chromium: each glyph Range is rectangulated, and lines are counted by
    the vertical position of its first glyph. */
const renderedLines = node => {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const ys = new Set();
  let text;
  while ((text = walker.nextNode())) {
    for (let offset = 0; offset < text.data.length; offset++) {
      if (!/\S/.test(text.data[offset])) continue;
      const range = document.createRange();
      range.setStart(text, offset); range.setEnd(text, offset + 1);
      const rect = range.getBoundingClientRect();
      if (rect.width || rect.height) ys.add(Math.round(rect.y));
    }
  }
  return ys.size;
};

test('a chat message pasted with real newlines keeps one visual line per newline', async () => {
  const base = await storybookPreview();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    // The story carries its own play() that pastes and sends this very
    // draft; with it running, its bubble matches the same locator and both
    // actors race on the composer. embed=true disables play in the Storybook
    // preview, so this measured run owns the only paste-and-send.
    await page.goto(`${base}/iframe.html?id=app-fleet-chat-multiline-send--draft&viewMode=story&embed=true`);
    const field = page.getByRole('textbox', { name: 'Message' });
    await field.waitFor();
    await field.click();
    // insertText dispatches real input events the way a clipboard paste does.
    await page.keyboard.insertText('第一句说明来意\n第二句补充细节\n第三句收尾');
    assert.equal((await field.inputValue()).split('\n').length, 3, 'the composer keeps every pasted line');
    await page.keyboard.press('Enter');
    // The fixture session's transcript carries its own history bubbles; the
    // bubble this test owns is the one that contains the pasted lines.
    const bubble = page.locator('[data-agent-message="user"] [data-chat-content]').filter({ hasText: '第一句说明来意' });
    await bubble.waitFor();
    const sent = await bubble.textContent();
    for (const line of ['第一句说明来意', '第二句补充细节', '第三句收尾'])
      assert.ok(sent.includes(line), `the bubble keeps the text of "${line}"`);
    // The reported bug: markdown read each single newline as a CommonMark
    // soft break and joined the message onto one line. The bubble must show
    // as many visual lines as the message has newline-separated segments.
    assert.equal(await bubble.evaluate(renderedLines), 3, 'the bubble renders one line per pasted line');
  } finally { await browser.close(); }
});
