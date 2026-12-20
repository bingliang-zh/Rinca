async (page) => {
  const assert = {
    ok(value, message) { if (!value) throw new Error(message || 'Assertion failed'); },
    equal(a, b, message) { this.ok(a === b, message || `${a} !== ${b}`); },
    deepEqual(a, b) { this.equal(JSON.stringify(a), JSON.stringify(b)); },
  };
  const acceptancePage = page;
  page = await page.context().newPage();
  const base = 'http://127.0.0.1:5175';
  const fixture = { root: { type: 'split', dir: 'h', ratio: .45,
    a: { type: 'pane', view: 'sessions', session: null },
    b: { type: 'pane', view: 'rich', session: 's3' } } };
  const shell = await (await page.request.get(base + '/api/shell/layout')).json();
  const board = await (await page.request.get(base + '/api/kanban/layout')).json();
  const errors = [];
  const onError = error => errors.push(error.message);
  page.on('pageerror', onError);
  try {
    await page.request.put(base + '/api/shell/layout', { data: fixture });
    await page.setViewportSize({ width: 1200, height: 650 });
    await page.goto(base);
    await page.bringToFront();
    const panes = page.locator('.pane');
    const selectPane = index => page.locator('.mobiletabs .tab').nth(index).click();
    const inputFits = async () => { const bounds = await page.locator('textarea:visible').first().evaluate(el => {
      const box = el.getBoundingClientRect(), pane = el.closest('.pane').getBoundingClientRect();
      return { fits: box.top >= pane.top && box.bottom <= pane.bottom && box.bottom <= innerHeight && box.height >= 40,
        input: box.toJSON(), pane: pane.toJSON(), viewport: [innerWidth, innerHeight] };
    }); assert.ok(bounds.fits, `Composer bounds: ${JSON.stringify(bounds)}`); };
    await page.waitForFunction(() => document.querySelectorAll('.pane').length === 2);
    assert.equal(await page.locator('[aria-label="Workspace panes"]').count(), 0, 'roomy desktop must not render a pane switcher');
    await inputFits();
    assert.equal(await page.locator('.divider').first().evaluate(el => el.getBoundingClientRect().width), 1);
    const draft = panes.nth(1).locator('textarea:visible');
    await draft.fill('keep this draft');
    await panes.nth(1).getByRole('button', { name: 'New pane right' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.pane').length === 3);
    assert.equal(await page.locator('textarea:visible').first().inputValue(), 'keep this draft', 'splitting must preserve the source draft');
    await page.setViewportSize({ width: 800, height: 600 });
    assert.equal(await page.locator('.pane:visible').count(), 3, 'narrow panes must not trigger mobile mode on desktop');
    assert.equal(await page.locator('.mobiletabs').count(), 0);
    await page.setViewportSize({ width: 699, height: 600 });
    await page.locator('.mobiletabs').waitFor({ state: 'visible' });
    assert.ok(await page.locator('.mobiletabs').evaluate(el => el.getBoundingClientRect().bottom === innerHeight), 'tabs stay at the bottom without hover');
    await selectPane(1);
    await inputFits();
    await page.setViewportSize({ width: 700, height: 600 });
    await page.waitForFunction(() => !document.querySelector('.mobiletabs'));
    assert.equal(await page.locator('.pane:visible').count(), 3, '700px restores the tree regardless of pane widths');
    await page.setViewportSize({ width: 390, height: 844 });
    await selectPane(1);
    await inputFits();
    assert.equal(await page.locator('textarea:visible').inputValue(), 'keep this draft', 'mobile transition must preserve draft');
    await page.locator('textarea:visible').fill('mobile draft');
    await page.locator('.pane:visible').getByRole('button', { name: 'New pane right' }).click();
    assert.equal(await panes.count(), 4, 'splitting must remain available in compact mode');
    await selectPane(2);
    await page.locator('.pane:visible').getByRole('button', { name: 'Close pane', exact: true }).click();
    await selectPane(1);
    await page.setViewportSize({ width: 1200, height: 650 });
    assert.equal(await page.locator('textarea:visible').first().inputValue(), 'mobile draft');
    await page.getByRole('button', { name: 'TUI mode' }).first().click();
    await page.getByRole('button', { name: 'Chat mode' }).first().click();
    assert.equal(await page.locator('textarea:visible').first().inputValue(), 'mobile draft', 'renderer toggle must preserve draft');
    await page.locator('textarea:visible').first().fill('shared history marker');
    await page.locator('textarea:visible').first().press('Enter');
    await page.getByRole('button', { name: 'TUI mode' }).first().click();
    await page.locator('.ct:visible .term').getByText('shared history marker', { exact: true }).waitFor({ timeout: 3000 });
    await page.getByRole('button', { name: 'Chat mode' }).first().click();
    await page.locator('.cr:visible .mermaid svg').first().waitFor({ timeout: 10000 });
    await inputFits();
    assert.equal(await page.locator('.cr:visible .msg.user').count(), 2, 'duplicate panes must share session messages');
    await page.locator('textarea:visible').first().fill('mobile draft');
    const divider = page.locator('.divider').first();
    assert.ok(await divider.evaluate(el => getComputedStyle(el).backgroundColor !== getComputedStyle(document.body).backgroundColor), 'divider is highlighted before hover');
    const rect = await divider.boundingBox();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.down();
    await page.mouse.move(450, rect.y + rect.height / 2);
    await page.mouse.up();
    assert.ok((await panes.first().boundingBox()).width < 500, 'divider must resize panes');
    const source = page.locator(`[data-pane-id="${await panes.nth(1).getAttribute('data-pane-id')}"]`);
    const target = page.locator(`[data-pane-id="${await panes.nth(2).getAttribute('data-pane-id')}"]`);
    for (const edge of ['top', 'right']) {
      await source.locator('.hd .grip').hover();
      const handle = await source.locator('.hd .grip').boundingBox(), box = await target.boundingBox();
      await page.mouse.move(handle.x + 3, handle.y + 5); await page.mouse.down();
      await page.mouse.move(handle.x + 15, handle.y + 15, { steps: 3 });
      const x = edge === 'top' ? box.x + box.width / 2 : box.x + box.width - 8;
      const y = edge === 'top' ? box.y + 8 : box.y + box.height / 2;
      await page.mouse.move(x, y, { steps: 8 }); await page.mouse.move(x, y);
      const preview = target.locator(`.drop-preview.${edge}`);
      await preview.waitFor({ state: 'visible' });
      const highlight = await preview.boundingBox();
      assert.ok(Math.abs((edge === 'top' ? highlight.height / box.height : highlight.width / box.width) - .5) < .01, 'preview covers the target half');
      await page.mouse.up();
      const moved = await source.boundingBox(), destination = await target.boundingBox();
      assert.ok(edge === 'top' ? moved.y < destination.y : moved.x > destination.x, 'drop direction must rearrange the panes');
      assert.equal(await source.locator('textarea:visible').inputValue(), 'mobile draft', 'directional move keeps the original draft');
      assert.equal(await panes.count(), 3, 'move neither duplicates nor closes a pane');
    }
    await page.waitForTimeout(400);
    const saved = await (await page.request.get(base + '/api/shell/layout')).json();
    assert.ok(saved.root.ratio < .4, 'ratio must persist');
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.pane').length === 3);
    assert.ok((await panes.first().boundingBox()).width < 500, 'saved ratio must reload');
    await panes.first().getByLabel('Pane view').selectOption('kanban');
    await page.waitForSelector('.kb .card');
    const row = page.locator('.kb .mrow').filter({ hasText: 'riko' });
    const card = row.locator('.card').filter({ hasText: 'Fix SearXNG' });
    await card.dragTo(row.locator('.cell').first());
    assert.ok(await row.locator('.cell').first().getByText('Fix SearXNG proxy route').count());
    await card.dragTo(page.locator('.kb .mrow').filter({ hasText: 'spark' }).locator('.cell').last());
    assert.ok(await row.locator('.cell').first().getByText('Fix SearXNG proxy route').count(), 'cross-device drop must not change placement');
    await page.setViewportSize({ width: 300, height: 700 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.pane').getBoundingClientRect().width === 300);
    await selectPane(0);
    await panes.first().getByLabel('Pane view').selectOption('sessions');
    assert.ok(await page.evaluate(() => document.querySelector('.ss').scrollWidth <= 300), 'session controls must fit 300px pane');
    await panes.first().locator('.ss:visible').getByText('Migrate sessions store to DB', { exact: true }).click();
    await page.waitForSelector('.cr:visible h1');
    assert.equal(await page.locator('.cr:visible h1').textContent(), 'Migrate sessions store to DB', 'session opens in the active mobile pane');
    await inputFits();
    await page.setViewportSize({ width: 1200, height: 650 });
    await panes.last().getByRole('button', { name: 'Close pane', exact: true }).click();
    await panes.last().getByRole('button', { name: 'Close pane', exact: true }).click();
    assert.equal(await panes.count(), 1);
    await panes.getByRole('button', { name: 'New pane bottom' }).click();
    await page.setViewportSize({ width: 1200, height: 350 });
    assert.equal(await page.locator('.mobiletabs').count(), 0, 'short browser height must not trigger mobile mode');
    assert.equal(await page.locator('.pane:visible').count(), 2);
    await inputFits();
    await page.setViewportSize({ width: 1200, height: 361 });
    await page.waitForFunction(() => !document.querySelector('.mobiletabs'));
    await inputFits();
    await page.getByRole('button', { name: 'TUI mode' }).first().click();
    await inputFits();
    await page.setViewportSize({ width: 1200, height: 650 });
    await panes.last().getByRole('button', { name: 'Close pane', exact: true }).click();
    assert.ok(await panes.getByRole('button', { name: 'Close pane', exact: true }).isDisabled(), 'last pane cannot be closed');
    let stored;
    for (let attempt = 0; attempt < 30 && stored?.root?.type !== 'pane'; attempt++) {
      await page.waitForTimeout(100);
      stored = await (await page.request.get(base + '/api/shell/layout')).json();
    }
    assert.equal(stored.root.type, 'pane', 'wait for debounce before testing load recovery');
    const route = '**/api/shell/layout';
    await page.route(route, handler => handler.request().method() === 'GET'
      ? handler.fulfill({ status: 503, body: 'offline' }) : handler.continue());
    await page.reload();
    await page.getByRole('alert').waitFor();
    assert.equal(await panes.count(), 0, 'failed load must not create and save defaults');
    await page.unroute(route);
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.waitForSelector('.pane');
    assert.equal(await panes.count(), 1, 'retry must load the saved single pane');
    await page.route(route, handler => handler.request().method() === 'PUT'
      ? handler.fulfill({ status: 503, body: 'offline' }) : handler.continue());
    await panes.first().getByLabel('Pane view').selectOption('settings');
    await page.getByRole('alert').waitFor();
    await page.unroute(route);
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByRole('alert').waitFor({ state: 'hidden' });
    await panes.getByRole('button', { name: 'New pane right' }).click();
    await panes.last().getByLabel('Pane view').selectOption('chat');
    await page.setViewportSize({ width: 500, height: 600 });
    await selectPane(1);
    await page.locator('textarea:visible').fill('tab reorder draft');
    const tabs = page.locator('.mobiletabs .tab');
    const order = () => tabs.evaluateAll(elements => elements.map(el => el.dataset.tabId));
    const before = await order();
    const swipe = await tabs.first().boundingBox();
    await page.mouse.move(swipe.x + 10, swipe.y + 10); await page.mouse.down();
    await page.mouse.move(swipe.x + 30, swipe.y + 10);
    await page.waitForTimeout(400);
    assert.equal(await page.locator('.mobiletabs.reordering').count(), 0, 'early swipe cancels the hold');
    assert.ok(await page.locator('.mobiletabs').evaluate(el => el.dispatchEvent(new Event('touchmove', { cancelable: true }))), 'ordinary swipe must allow native scrolling');
    await page.mouse.up();
    for (const commit of [false, true]) {
      const from = await tabs.first().boundingBox(), to = await tabs.last().boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
      await page.locator('.mobiletabs.reordering').waitFor();
      assert.ok(await page.locator('.mobiletabs').evaluate(el => !el.dispatchEvent(new Event('touchmove', { cancelable: true }))), 'active hold must prevent native touch panning');
      await page.mouse.move(to.x + to.width - 4, to.y + to.height / 2, { steps: 4 });
      await page.locator('.mobiletabs .insert-after').waitFor();
      if (!commit) await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.deepEqual(await order(), commit ? [...before].reverse() : before);
      assert.equal(await page.locator('textarea:visible').inputValue(), 'tab reorder draft', 'tab reorder must preserve the selected pane and draft');
    }
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForSelector('.mobiletabs');
    assert.ok((await tabs.first().textContent()).includes('Chat'));
    assert.ok((await tabs.last().textContent()).includes('Settings'), 'tab order must survive reload');
    assert.deepEqual(errors, []);
    return 'PASS: identity, shared chat, diagrams, split, directional drop, resize, mobile tab hold/reorder/cancel, persistence, board guard, load/save recovery';
  } finally {
    await page.unroute('**/api/shell/layout');
    page.off('pageerror', onError);
    await page.request.put(base + '/api/shell/layout', { data: shell });
    if (board.devices) await page.request.put(base + '/api/kanban/layout', { data: board });
    await page.close();
    await acceptancePage.bringToFront();
  }
}
