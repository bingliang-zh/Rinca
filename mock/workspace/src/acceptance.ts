import { expect, userEvent, waitFor } from 'storybook/test';
import { applyAppearance, type AppAppearance } from '../../../web/app/src/theme';

/* Shared helpers for the workspace acceptance stories. Every check runs inside
   the story's own canvas, so a failure is reproducible from the story URL and
   no test needs a separately started server. */

// Screenshot capture and viewport sizing are runner-only capabilities; interactions are not.
export const underRunner = (globalThis as Record<string, unknown>).__vitest_worker__ !== undefined;
export const browser = () => import('vitest/browser');
export const keyboard = async (keys: string) => {
  const key = keys.replace(/^\{|\}$/g, '');
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  document.activeElement?.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
  await frame();
};
export const fill = async (element: Element, text: string) => {
  await userEvent.clear(element);
  await userEvent.type(element, text);
};
export const click = async (element: Element) => { (element as HTMLElement).click(); await frame(); };
export async function runnerViewport(width: number, height: number): Promise<void> {
  if (underRunner) await (await browser()).page.viewport(width, height);
}

declare global {
  interface Window {
    __storyViewport?: [number, number];
    __captureStoryPage?: (prepare?: () => Promise<void>) => Promise<void>;
  }
}

// Capture the preview state before runner-only interactions change it.
export async function capturePage(prepare?: () => Promise<void>) {
  await window.__captureStoryPage?.(prepare);
}

// Only a shared viewport request changes the page golden dimensions.
export async function screenshotViewport(width: number, height: number): Promise<void> {
  if (underRunner) {
    window.__storyViewport = [width, height];
    await runnerViewport(width, height);
  }
  else await (window as Window & { __hubScreenshotViewport?: (width: number, height: number) => Promise<void> })
    .__hubScreenshotViewport?.(width, height);
}

/* The story queries are written against the shipped markup, so a missing node
   is a failed check rather than a value to unwrap at every call site. */
export function must<T>(found: T | null | undefined, what: string): T {
  if (found === null || found === undefined) throw new Error(`missing ${what}`);
  return found;
}
export const one = <T extends Element>(selector: string, root: ParentNode = document): T =>
  must(root.querySelector<T>(selector), selector);
export const all = <T extends Element>(selector: string, root: ParentNode = document): T[] =>
  [...root.querySelectorAll<T>(selector)];
export const pane = () => one<HTMLElement>('[data-pane]');
/* Both views stay mounted inside their pane's view slots, so an order check
   reads the list that is actually shown rather than every row in the document. */
export const rows = () => all<HTMLElement>('[data-device-body] article[data-device-id], [data-kanban] > [data-device-lane]')
  .filter(el => el.offsetParent).map(el => el.dataset.deviceId);
export const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

/* The view picker is localized, so a case names a view in both languages. */
export async function openView(...labels: string[]): Promise<void> {
  one<HTMLButtonElement>('[data-pane-view-trigger]').click();
  await frame();
  const option = all<HTMLElement>('[role="option"]')
    .find(candidate => labels.some(label => (candidate.textContent ?? '').includes(label)));
  if (!option) throw new Error(`no view option named ${labels.join(' or ')}`);
  option.click();
  await settle();
}

/* The header retires controls by container width, so a case walks the
   breakpoints by resizing the workspace box rather than the browser window. */
export async function resizeWorkspace(width: number): Promise<void> {
  const workspace = one<HTMLElement>('.ws');
  workspace.style.width = `${width + 2}px`;
  await frame();
  // Scrollbar and border geometry can differ between headless and desktop Chrome.
  workspace.style.width = `${width + 2 + width - Math.round(pane().getBoundingClientRect().width)}px`;
  await waitFor(() => expect(Math.round(pane().getBoundingClientRect().width)).toBe(width));
}

/* The canvas caps how wide a pane can get, so the widest case asks the box to
   fill it and reports the width it actually reached. */
export async function fillWorkspace(): Promise<number> {
  one<HTMLElement>('.ws').style.width = '100%';
  await frame();
  return Math.round(pane().getBoundingClientRect().width);
}

export const visible = (selector: string) => {
  const el = pane().querySelector(selector);
  return !!el && getComputedStyle(el).display !== 'none';
};

export const box = (selector: string | Element) => {
  const el = typeof selector === 'string' ? one(selector) : selector;
  const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
  return { width: Math.round(rect.width), height: Math.round(rect.height), radius: style.borderRadius,
    background: style.backgroundColor, color: style.color };
};

/* A snapshot is named explicitly: the auto-generated name counts assertions,
   so a retried or reordered case would silently compare against the wrong
   reference, and one case that checks two themes needs two stable names. */
export async function captureInRunner(selector: string | HTMLElement | SVGElement, name: string, keepPointer = false,
  mask: string[] = []): Promise<void> {
  if (underRunner) await shot(selector, name, keepPointer, mask);
}

/* `mask` blanks one piece of chrome that the browser may or may not draw (a
   focus ring that survives a pointer drag), so the layout under test stays
   comparable while the ring cannot flip a golden. */
export async function shot(selector: string | HTMLElement | SVGElement, name: string, keepPointer = false,
  mask: string[] = []): Promise<void> {
  const { visShot } = await import('./visScreenshot');
  await visShot(selector, name.replace(/[^a-z0-9]/gi, '').toLowerCase(), keepPointer, mask);
}

/* Appearance is a Storybook global, but a case can also switch it in place so
   one story covers both themes instead of duplicating itself. */
export async function withAppearance<T>(appearance: AppAppearance, run: () => Promise<T>): Promise<T> {
  const previous = (document.documentElement.dataset.appAppearance ?? 'dark') as AppAppearance;
  // A theme swap changes every token, so two frames are needed before the
  // first paint of the new appearance is complete enough to capture.
  applyAppearance(appearance);
  await frame();
  await frame();
  try {
    return await run();
  } finally {
    applyAppearance(previous);
    await frame();
    await frame();
  }
}

/* A CSS custom property resolves only on an element in the document, so a
   semantic colour is read through a probe rather than parsed from the sheet. */
export function tokenColor(name: string): string {
  const probe = document.createElement('span');
  document.body.append(probe);
  probe.style.color = `var(${name})`;
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

export async function settle(): Promise<void> {
  await frame();
  await new Promise<void>(resolve => setTimeout(resolve, 60));
}

/* xterm writes to its canvas on its own schedule, so a capture can catch it
   mid-repaint and diff a whole text line. Hold until the row text and a real
   task turn agree twice; a terminal that is still streaming keeps changing. */
export async function settleTerminal(root: ParentNode = document): Promise<void> {
  let previous = '';
  for (let pass = 0; pass < 20; pass += 1) {
    await frame();
    const text = root.querySelector('.xterm-rows')?.textContent ?? '';
    if (pass > 1 && text === previous) return;
    previous = text;
    await new Promise<void>(resolve => setTimeout(resolve, 60));
  }
}
