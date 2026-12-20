async (page) => {
  const acceptance = page;
  page = await page.context().newPage();
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const requests = [], errors = [];
  page.on('request', request => { if (/\/api\/.*layout/.test(request.url())) requests.push(request.url()); });
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto('http://127.0.0.1:5175/__layouts');
    await page.bringToFront();
    await page.locator('[data-preview]').first().waitFor({ timeout: 3000 });
    assert(await page.locator('[data-preview]').count() === 30, 'all five views and six sizes');
    assert(await page.locator('[data-preview] .split-action:not(:disabled)').count() === 0, 'responsive previews cannot change topology');
    const failures = await page.locator('[data-preview]').evaluateAll(frames => {
      const inside = (a, b) => a.width > 0 && a.height > 0 && a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      return frames.flatMap(frame => {
        const pane = frame.querySelector('.pane'), box = pane.getBoundingClientRect();
        const close = pane.querySelector('[aria-label="Close pane"]');
        const problems = [];
        if (!inside(close.getBoundingClientRect(), box)) problems.push('close clipped');
        const input = [...pane.querySelectorAll('textarea')].find(el => el.getBoundingClientRect().height);
        if (frame.dataset.chat === 'true' && box.height >= 56 && (!input || !inside(input.getBoundingClientRect(), box))) problems.push('composer clipped');
        return problems.map(problem => `${frame.dataset.preview}: ${problem}`);
      });
    });
    assert(!failures.length, failures.join('\n'));
    for (const view of ['settings', 'sessions']) {
      const card = page.locator(`[data-case="${view}-tiny"]`);
      await card.getByRole('button', { name: 'Open overlay' }).click();
      const dialog = card.getByRole('dialog');
      await dialog.waitFor();
      assert(await dialog.evaluate(el => {
        const box = el.getBoundingClientRect(), pane = el.closest('.pane').getBoundingClientRect();
        const close = el.closest('.pane').querySelector('[aria-label="Close pane"]').getBoundingClientRect();
        return box.left >= pane.left && box.right <= pane.right + 1 && box.top >= close.bottom && box.bottom <= pane.bottom + 1;
      }), `${view} overlay must stay below pane close`);
      await dialog.getByRole('button', { name: /Close/ }).click();
    }
    const chat = page.locator('[data-case="rich-short"]');
    await chat.locator('textarea:visible').fill('tiny draft');
    assert(await chat.locator('textarea:visible').inputValue() === 'tiny draft', 'short composer remains editable');
    await chat.getByRole('button', { name: 'Reset preview' }).click();
    assert(await chat.locator('textarea:visible').inputValue() === '', 'reset discards only preview state');
    assert(!requests.length, `gallery touched persisted layouts: ${requests}`);
    assert(!errors.length, errors.join('\n'));
    return 'PASS: all view/size frames, close priority, composers, bounded overlays, preview isolation';
  } finally { await page.close(); await acceptance.bringToFront(); }
}
