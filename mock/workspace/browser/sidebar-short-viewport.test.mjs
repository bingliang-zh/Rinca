import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { storybookPreview } from './storybook-preview.mjs';

/* The reported bug: at a 500px-tall browser window the sidebar nav could not
   shrink, so it pushed the version row off-screen and grew no scrollbar. The
   repro story restores the pre-fix CSS; both stories run at a real 1000x500
   viewport so the fix and the bug are each shown by a screenshot. */
const shellBottom = page => page.locator('.hub-shell-preview').evaluate(
  host => host.getBoundingClientRect().bottom);
const versionBox = page => page.locator('[data-sidebar-version]').first().evaluate(
  el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });

async function openStory(base, id) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 500 } });
  await page.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
  await page.locator('[data-sidebar-version]').first().waitFor();
  await page.locator('[data-side-nav] a').first().waitFor();
  return { browser, page };
}

test('Short viewport keeps the version row visible with a scrolling nav (fixed)', async () => {
  const base = await storybookPreview();
  const { browser, page } = await openStory(base, 'app-sidebar-short-viewport--version-stays-visible-at-short-height');
  try {
    const nav = await page.locator('[data-side-nav]').first()
      .evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY }));
    assert.ok(nav.scrollHeight > nav.clientHeight, 'nav should overflow and scroll at 500px height');
    assert.equal(nav.overflowY, 'auto');
    const [bottom, version] = await Promise.all([shellBottom(page), versionBox(page)]);
    assert.ok(version.bottom <= bottom + 1, `version bottom ${version.bottom} must sit inside the shell bottom ${bottom}`);
    await page.screenshot({ path: '/tmp/sidebar-500-fixed.png' });
  } finally { await browser.close(); }
});

test('Short viewport hides the version row before the fix (repro)', async () => {
  const base = await storybookPreview();
  const { browser, page } = await openStory(base, 'app-sidebar-short-viewport--version-stays-visible-at-short-height');
  try {
    // Restore the pre-fix rules in the shipped shell: no min-height:0, no
    // overflow on the nav, no flex-shrink:0 pinning of brand and version.
    await page.addStyleTag({ content: '[data-side-nav] { min-height: auto; overflow: visible; } '
      + '[data-sidebar-version], [data-sidebar-brand] { flex-shrink: 1; }' });
    // The bug: the unshrinkable nav pushes the version row below the shell.
    await page.waitForFunction(() => {
      const host = document.querySelector('.hub-shell-preview')?.getBoundingClientRect();
      const row = document.querySelector('[data-sidebar-version]')?.getBoundingClientRect();
      return host && row && row.bottom > host.bottom + 1;
    }, undefined, { timeout: 5000 });
    await page.screenshot({ path: '/tmp/sidebar-500-repro.png' });
  } finally { await browser.close(); }
});
