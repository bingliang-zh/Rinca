import { afterEach, beforeEach } from 'vitest';
import { page, commands } from 'vitest/browser';
import { vis } from 'storybook-addon-vis/vitest-setup';

// Disable automatic Vis captures; every story still runs as a component test.
vis.setup({ auto: false });

if (import.meta.env.VITE_CAPTURE_PAGES === '1') {
  beforeEach(async ({ task }) => {
    await commands.watchStory();
    window.__captureStoryPage = async prepare => {
      const [width, height] = window.__storyViewport ?? [1280, 800];
      const inner = [window.innerWidth, window.innerHeight];
      const scroll = [window.scrollX, window.scrollY];
      const previous = await commands.prepareViewport(width, height);
      try {
        await page.viewport(width, height);
        // Element screenshots scroll the target into view; the standalone
        // preview starts at the top of the document.
        window.scrollTo(0, 0);
        await prepare?.();
        await commands.saveViewport(task.meta.storyId);
        delete window.__captureStoryPage;
      } finally {
        await commands.prepareViewport(previous.width, previous.height);
        await page.viewport(...inner);
        window.scrollTo(...scroll);
      }
    };
  });
  afterEach(async ({ story }) => {
    try {
      if (typeof story?.play !== 'function') throw new Error('Missing story play function');
      await window.__captureStoryPage?.();
    } finally {
      delete window.__storyViewport;
      delete window.__captureStoryPage;
      await commands.finishStory();
    }
  });
}

/* The whole pixel suite shares one browser page, so page-level input state
   leaks from one story's interactions into the next story's pixels: a stale
   keyboard focus (or the focus-visible modality it arms) paints focus rings,
   a leftover text selection paints selection backgrounds, a scrolled
   document shifts every later capture, and a language a story wrote for its
   own dictionary coverage repaints every later story in that language.
   Reset those channels before each story so a capture depends only on the
   story under test, never on suite order. The language resets to English —
   navigator-dependent defaults would otherwise let the container locale
   leak in; stories that cover another language set it explicitly, and the
   preview decorator pins the same default for the AI runner. Stories that
   *want* a focus ring focus the element in their own play(); nothing
   inherits focus by accident. The pointer is parked per capture in
   visScreenshot, and appearance/accent are restored per story by the
   preview decorator, so neither belongs here. */
beforeEach(() => {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
  window.getSelection()?.removeAllRanges();
  const scroller = document.scrollingElement ?? document.documentElement;
  scroller.scrollTo(0, 0);
  window.scrollTo(0, 0);
  try { localStorage.setItem('ai-proxy-hub.app.lang', 'en'); } catch { /* Storage is optional. */ }
});
