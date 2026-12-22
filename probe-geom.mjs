// Temporary geometry probe for the Pi image replay divergence: dump the
// rendered rects of the TUI replay pane content (in capture coordinates).
import { chromium } from 'playwright';

const url = process.env.PROBE_URL || 'http://127.0.0.1:6006';
const story = 'app-fleet-chat-message-types--pi-image-preview';
const browser = await chromium.launch({ headless: true, args: ['--font-render-hinting=full', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu', '--disable-avx', '--disable-avx2'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(`${url}/iframe.html?id=${story}&viewMode=story`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__STORYBOOK_PREVIEW__?.storyRenders?.some(r => ['finished', 'errored'].includes(r.phase)), null, { timeout: 60000 });
await page.waitForSelector('[data-pi-image] img', { timeout: 60000 });
await page.evaluate(() => document.querySelector('[data-pi-image] img').decode());
await page.getByRole('button', { name: 'TUI mode' }).click();
await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.includes('Here’s the app icon'), null, { timeout: 60000 });
for (let i = 0; i < 3; i++) await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const dump = await page.evaluate(() => {
  const pane = document.querySelector('[data-pane]');
  const pr = pane.getBoundingClientRect();
  const rel = r => [Math.round((r.top - pr.top) * 100) / 100, Math.round((r.left - pr.left) * 100) / 100, Math.round(r.height * 100) / 100, Math.round(r.width * 100) / 100].join(',');
  const rows = [...document.querySelectorAll('.xterm-rows > div')].slice(0, 10).map(r => `${r.textContent.trim().slice(0, 16)}@${rel(r.getBoundingClientRect())}`);
  const term = document.querySelector('.xterm-rows').getBoundingClientRect();
  const scroller = document.querySelector('.xterm-viewport')?.firstElementChild?.getBoundingClientRect();
  const status = document.querySelector('[data-pane-status], [data-status-bar]')?.getBoundingClientRect();
  // Left chat side: the diverging bands are x<258 (message text lines).
  const img = document.querySelector('.chat-message-image');
  const msgs = [...document.querySelectorAll('[data-message], .chat-message, [data-chat-message]')].slice(0, 12)
    .map(m => `${(m.textContent || '').trim().slice(0, 22)}@${rel(m.getBoundingClientRect())}`);
  const texts = [...document.querySelectorAll('.chat-markdown p, .chat-markdown *')].slice(0, 20)
    .filter(e => e.children.length === 0 && e.textContent.trim())
    .map(e => `${e.textContent.trim().slice(0, 22)}@${rel(e.getBoundingClientRect())}#${getComputedStyle(e).fontFamily.split(',')[0]}`);
  return { pane: [pr.width, pr.height].join('x'), dpr: window.devicePixelRatio,
    scrollbar: document.documentElement.offsetWidth - document.documentElement.clientWidth,
    img: img ? { rect: rel(img.getBoundingClientRect()), nat: [img.naturalWidth, img.naturalHeight].join('x'), css: [img.clientWidth, img.clientHeight].join('x') } : null,
    msgs, texts, term: rel(term), viewport: scroller ? rel(scroller) : null, status: status ? rel(status) : null, rows };
});
console.log('GEOM', JSON.stringify(dump, null, 1));
console.log('TEXTS');
for (const t of dump.texts) console.log(' ', t);
await browser.close();
