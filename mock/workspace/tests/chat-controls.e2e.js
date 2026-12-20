async (acceptance) => {
  const page = await acceptance.context().newPage();
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  try {
    await page.goto('http://127.0.0.1:5175/__layouts');
    await page.bringToFront();
    for (const size of ['desktop', 'narrow', 'tiny', 'short']) {
      const card = page.locator(`[data-case="rich-${size}"]`), input = card.locator('textarea:visible');
      await input.fill('/');
      const list = card.getByRole('listbox', { name: 'Commands' });
      await list.waitFor({ timeout: 2000 });
      assert(await list.evaluate(el => {
        const r = el.getBoundingClientRect(), pane = el.closest('.pane').getBoundingClientRect();
        const input = el.closest('.pane').querySelector('.chat-renderer:not([hidden]) textarea').getBoundingClientRect();
        return r.height > 0 && r.top >= pane.top + 29 && r.bottom <= input.top && el.scrollWidth <= el.clientWidth;
      }), `${size}: suggestions bounded above input and below chrome`);
      await input.press('ArrowUp');
      assert(await list.getByRole('option', { selected: true }).evaluate(el => {
        const r = el.getBoundingClientRect(), p = el.parentElement.getBoundingClientRect();
        return r.top >= p.top && r.bottom <= p.bottom + 1;
      }), `${size}: keyboard selection scrolls into view`);
      await input.press('Enter');
      assert(await input.inputValue() === '' && await list.count() === 0, 'command executes and clears draft');
    }
    const chat = page.locator('[data-case="rich-short"]');
    await chat.locator('textarea:visible').fill('retained draft');
    await chat.getByRole('button', { name: 'TUI mode' }).click();
    assert(await chat.locator('textarea:visible').inputValue() === 'retained draft', 'mode switch retains draft');
    assert(await chat.locator('.ct textarea').evaluate(el => {
      const css = getComputedStyle(el); return css.borderRadius === '0px' && css.backgroundColor === 'rgba(0, 0, 0, 0)';
    }), 'terminal input is transparent and square');
    await chat.locator('textarea:visible').fill('/sta');
    await chat.getByRole('option', { name: /\/status/ }).click();
    assert(await chat.locator('textarea:visible').inputValue() === '', 'TUI uses the same commands');
    await chat.getByRole('button', { name: 'Chat mode' }).click();
    assert(await chat.locator('.hd select option').count() === 4, 'one Chat entry, no duplicate mode controls');
    assert(await page.locator('select').evaluateAll(els => els.every(el => {
      const css = getComputedStyle(el); return css.appearance === 'none' && parseFloat(css.paddingRight) >= 22;
    })), 'all select chevrons have trailing space');
    // Focus rather than hover: a hover state does not survive the measuring call.
    const narrow = page.locator('[data-case="rich-narrow"]');
    await narrow.locator('.hd select').focus();
    await page.keyboard.press('Tab');
    const hint = await narrow.evaluate(card => {
      const mode = card.querySelector('.mode-action');
      if (document.activeElement !== mode) return 'tab did not reach the mode toggle';
      const css = getComputedStyle(mode, '::after');
      if (css.content === 'none') return 'no hint on focus';
      const box = mode.getBoundingClientRect(), pane = card.querySelector('.pane').getBoundingClientRect();
      const width = parseFloat(css.width);
      const right = box.right - parseFloat(css.marginRight);
      return css.content === '"TUI mode"'
        && right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth) - width >= pane.left
        && right <= pane.right + 0.5 ? '' : `hint missing or escapes the pane: ${css.content} ${right} ${pane.right}`;
    });
    assert(!hint, hint);
    assert(await page.locator('.mode-action').first().evaluate(el => {
      const css = getComputedStyle(el); return css.borderStyle === 'none' && css.backgroundColor === 'rgba(0, 0, 0, 0)';
    }), 'mode toggle is borderless like the other header controls');
    // A half is 6px tall, so its hint must resolve against the 21px group.
    // Previews disable their halves, so assert the anchor structurally.
    const edge = await page.locator('[data-case="rich-desktop"]').evaluate(card => {
      const half = card.querySelector('.split-left'), group = half.closest('.split-group');
      return half.dataset.tip === 'New pane left' && !group.hasAttribute('data-tip')
        && getComputedStyle(half).position === 'static'
        ? '' : 'a split half must stay static and own its own data-tip';
    });
    assert(!edge, edge);
    return 'PASS: bounded suggestions, local keyboard scroll, commands in both modes, retained draft, terminal input, padded selects';
  } finally { await page.close(); await acceptance.bringToFront(); }
}
