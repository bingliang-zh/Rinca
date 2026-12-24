const watches = new WeakMap();
export function watchStory({ page }) {
  const errors = [];
  const onError = error => errors.push(error.message);
  const onConsole = message => { if (message.type() === 'error') errors.push(message.text()); };
  page.on('pageerror', onError);
  page.on('console', onConsole);
  watches.set(page, () => {
    page.off('pageerror', onError);
    page.off('console', onConsole);
    if (errors.length) throw new Error(errors.join('; '));
  });
}

export function finishStory({ page }) {
  const finish = watches.get(page);
  watches.delete(page);
  finish?.();
}

export async function prepareViewport({ page }, width, height) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width, height });
  return previous;
}
