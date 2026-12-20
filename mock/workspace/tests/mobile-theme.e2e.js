async (acceptance) => {
  const page = await acceptance.context().newPage();
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  let previous;
  try {
    await page.goto('http://127.0.0.1:5175/__layouts'); await page.bringToFront();
    previous = await page.evaluate(() => localStorage.getItem('workspace-theme'));
    for (const size of ['mobile', 'narrow']) {
      const board = page.locator(`[data-case="kanban-${size}"] .kb`);
      assert(await board.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${size}: no horizontal board canvas`);
      assert(await board.locator('.card').evaluateAll(cards => cards.every(el => {
        const r = el.getBoundingClientRect(), p = el.closest('.kb').getBoundingClientRect();
        return r.left >= p.left && r.right <= p.right + 1;
      })), `${size}: all statuses have full-width cards`);
    }
    const mobile = page.locator('[data-case="kanban-mobile"]');
    await mobile.getByRole('button', { name: 'Toggle riko' }).click();
    assert(await mobile.getByRole('button', { name: 'Toggle riko' }).getAttribute('aria-expanded') === 'false', 'touch-sized collapse control');
    await mobile.getByRole('button', { name: 'Toggle riko' }).click();
    await mobile.getByText('Fix SearXNG proxy route', { exact: true }).click();
    await mobile.locator('.cr:visible').waitFor();
    const settings = page.locator('[data-case="settings-mobile"]'), device = settings.locator('.card').first();
    const url = await device.locator('.url').textContent();
    assert(await settings.getByRole('button', { name: 'Remove', exact: true }).count() === 0, 'no destructive second action');
    await device.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await device.getByRole('button', { name: 'Connect', exact: true }).click();
    assert(await settings.locator('.card').count() === 3 && await device.locator('.url').textContent() === url, 'reconnect retains the original device');
    const theme = settings.getByLabel('Color theme');
    await page.locator('[data-case="rich-mobile"] textarea:visible').fill('theme draft');
    for (const mode of ['light', 'dark']) {
      await theme.selectOption(mode);
      await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, mode);
      assert(await page.locator('[data-case="rich-mobile"] .pane').evaluate((el, mode) => {
        const css = getComputedStyle(el); return css.colorScheme === mode && css.backgroundColor !== css.color;
      }, mode), `${mode}: inherited theme reaches other views`);
    }
    assert(await page.locator('[data-case="rich-mobile"] textarea:visible').inputValue() === 'theme draft', 'theme changes retain draft');
    await page.reload();
    assert(await page.locator('[data-case="settings-mobile"]').getByLabel('Color theme').inputValue() === 'dark', 'theme persists');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.locator('[data-case="settings-mobile"]').getByLabel('Color theme').selectOption('system');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    return 'PASS: mobile board, retained reconnect, shared/persistent themes and live system changes';
  } finally {
    if (previous !== undefined) await page.evaluate(value => value === null ? localStorage.removeItem('workspace-theme') : localStorage.setItem('workspace-theme', value), previous);
    await page.close(); await acceptance.bringToFront();
  }
}
