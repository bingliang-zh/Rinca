import { afterAll, beforeAll, expect, it } from 'vitest';
import { startTuiWheelEnvironment, waitFor, type TuiWheelEnvironment } from './harness/tui-wheel.js';
import type { Page } from 'playwright';
import { createStoryFixture } from '../mock/workspace/src/storybookFixtures.js';
// Hermetic regression for wheel scrolling in the Fleet TUI pane. The device
// is the REAL Go hub-fleet-gateway; the container runs the real hub (serving
// the real built /app SPA), the real gateway and a REAL Pi worker whose
// fabricated transcript is far longer than one terminal viewport.
//
// The reported regression: wheel-up in the TUI pane stops at the oldest
// painted frame and never reaches earlier history. Root cause: a long-lived
// worker paints past the gateway's 1 MiB terminal-ring budget, and the trim
// evicted the stream's first bytes — the mode-setting sequences (alternate
// screen, mouse tracking). A pane subscribing afterwards replayed a stream
// without them, so its xterm never enabled mouse tracking and wheel events
// scrolled xterm's own painted-frame scrollback instead of reaching Pi's
// viewport. The gateway now pins that prefix, so the pane always replays it.
//
// The fixture floods the terminal past the trim budget first (resize cycling
// repaints the full alt screen each time), then the browser wheel must walk
// from the newest marker (MSG119) to the earliest (MSG000) and back.

let env: TuiWheelEnvironment;
const pages: Page[] = [];

beforeAll(async () => { env = await startTuiWheelEnvironment(); });
afterAll(async () => {
  for (const [index, page] of pages.entries()) {
    if (!page.isClosed()) await page.screenshot({ path: `/tmp/tui-wheel-failure-${index}.png` }).catch(() => {});
  }
  await env?.stop();
});

const deviceAndSession = async (): Promise<{ device: string; session: string }> => {
  const { devices } = await (await fetch(`${env.base}/api/fleet/devices`)).json();
  const session = (await env.readJson<{ session: string }>('/tmp/expected.json')).session;
  if (!devices?.length) throw Error('no devices onboarded');
  return { device: devices[0].id, session };
};

/** The text of every row the xterm viewport currently paints. */
async function terminalRows(page: Page): Promise<string> {
  return page.evaluate(() => [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')]
    .map(row => row.textContent ?? '').join('\n'));
}

const firstMarker = (rows: string): string => rows.match(/MSG\d\d\d/)?.[0] ?? 'none';

async function ensureWorkspace(): Promise<string> {
  const { workspaces } = await (await fetch(`${env.base}/api/fleet/workspaces`)).json();
  if (workspaces.length) return workspaces[0].name;
  const created = await (await fetch(`${env.base}/api/fleet/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  return created.name;
}

async function openFixture() {
  const workspaceName = await ensureWorkspace();
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/gateway.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
  const { device, session } = await deviceAndSession();
  const detail = () =>
    fetch(`${env.base}/api/fleet/devices/${device}/sessions/${encodeURIComponent(session)}`, {})
      .then(async response => {
        if (!response.ok) throw Error(`snapshot HTTP ${response.status}`);
        return response.json();
      });

  // First detail read spawns the managed Pi worker; wait for it to attach.
  await waitFor(async () => {
    if ((await detail()).pi) return;
    throw Error(`worker not attached yet; gateway log tail: ${(await env.exec('tail -3 /tmp/gateway.log 2>&1')).output}`);
  }, 'session snapshot (gateway spawns its Pi worker on first use)', 180_000);

  return { workspaceName, device, session, detail };
}

it('completes installed Pi built-ins in Fleet Chat and opens the model selector', async () => {
  const { workspaceName, detail } = await openFixture();
  const { commands } = (await detail()).pi;
  // Storybook may abbreviate descriptions but must advertise real capabilities.
  const story = createStoryFixture({ view: 'chat', sessionCount: 1, modelCount: 48 });
  try {
    const { root } = await (await story.fetch('/api/fleet/workspaces/story-preview/pane-tree')).json();
    const snapshot = await story.fetch(`/__mock/gateway/sessions/${root.session}`, { headers: { 'X-Runtime-Id': root.runtime } });
    const advertised = (await snapshot.json()).pi.commands;
    expect(advertised).toContainEqual(expect.objectContaining({ name: 'model', source: 'builtin' }));
    for (const { name, source, status } of advertised) {
      expect(commands).toContainEqual(expect.objectContaining({ name, source, status }));
    }
  } finally { story.dispose(); }
  expect(commands).toContainEqual(expect.objectContaining({ name: 'login', source: 'builtin' }));
  const page = await openChat(workspaceName);
  const editor = page.locator('[data-chat-composer] textarea');
  await editor.fill('/mo');
  await page.getByRole('option', { name: /^\/model\b/ }).waitFor({ timeout: 15_000 });
  await editor.press('Enter');
  const picker = page.getByRole('group', { name: 'Choose a model' });
  await picker.waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden', timeout: 15_000 });
  await page.close();
  pages.pop();
});

it('scrolls the native TUI transcript with the mouse wheel', async () => {
  const { workspaceName, device, session } = await openFixture();
  // Flood the terminal past the ring's trim budget: swinging the viewport
  // between tiny and huge forces the full-screen TUI to repaint the whole
  // transcript viewport (tens of KB a frame); 20 swings pass the MiB budget.
  const resize = (cols: number, rows: number) =>
    fetch(`${env.base}/api/fleet/devices/${device}/sessions/${encodeURIComponent(session)}/terminal/resize`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cols, rows }),
    }).then(async response => { if (!response.ok) throw Error(`resize HTTP ${response.status}`); });
  for (let cycle = 0; cycle < 20; cycle++) {
    await resize(cycle % 2 ? 400 : 80, cycle % 2 ? 3 : 250);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await new Promise(resolve => setTimeout(resolve, 3000));

  const page = await openChat(workspaceName);
  await page.click('[data-pane-mode]');
  await checkWheel(page);
}, 600_000);

async function openChat(workspaceName: string) {
  const page = await env.browser.newPage({ viewport: { width: 1600, height: 1000 } });
  pages.push(page);
  await page.goto(`${env.base}/app/fleet`);
  await page.getByRole('button', { name: workspaceName, exact: true }).first().click();
  await page.waitForSelector('[data-pane-view-trigger]', { timeout: 60_000 });
  await page.click('[data-pane-view-trigger]');
  await page.getByRole('option', { name: 'Sessions' }).click();
  await page.waitForSelector('[data-session-open]', { timeout: 60_000 });
  await page.click('[data-session-open]');
  return page;
}

async function checkWheel(page: Page) {
  await page.waitForSelector('[data-pi-terminal]', { timeout: 60_000 });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')]
    .some(row => /MSG\d\d\d/.test(row.textContent ?? '')), undefined, { timeout: 180_000 })
    .catch(async () => {
      const dump = await page.evaluate(() => ({
        overlay: document.querySelector('[data-pi-terminal]')?.parentElement?.innerText ?? '',
        rows: [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')].map(row => row.textContent ?? '').slice(0, 6),
      }));
      throw Error(`TUI never painted transcript rows: ${JSON.stringify(dump).slice(0, 800)}`);
    });
  await page.waitForTimeout(2000);

  // Pin the mouse over the middle of the terminal, where wheel events belong.
  const box = await page.locator('[data-pi-terminal] .xterm-screen').boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

  // The pane opens parked at the newest output (following the end): the last
  // marker is on-screen and the beginning of the log is not.
  const startRows = await terminalRows(page);
  expect(startRows, `pane must open at the newest output: ${startRows.slice(0, 200)}`).toContain('MSG119');
  expect(startRows).not.toContain('MSG000');

  // Wheel up hard, polling as the viewport walks back: Pi's viewport scroll
  // moves line by line, so reaching the first message takes hundreds of
  // notches. The pre-fix pane stalled forever at its oldest painted frame.
  let reached = false;
  for (let notch = 0; notch < 900 && !reached; notch++) {
    await page.mouse.wheel(0, -120);
    if (notch % 25 === 24) {
      await page.waitForTimeout(120);
      reached = await page.evaluate(() => [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')]
        .some(row => (row.textContent ?? '').includes('MSG000')));
    }
  }
  if (!reached) {
    throw Error(`wheel-up never revealed the beginning of the transcript; viewport stopped at ${firstMarker(await terminalRows(page))}`);
  }

  // And back down again to the newest output.
  let returned = false;
  for (let notch = 0; notch < 900 && !returned; notch++) {
    await page.mouse.wheel(0, 120);
    if (notch % 25 === 24) {
      await page.waitForTimeout(120);
      returned = await page.evaluate(() => [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')]
        .some(row => (row.textContent ?? '').includes('MSG119')));
    }
  }
  if (!returned) {
    throw Error(`wheel-down never returned to the end of the transcript; viewport stopped at ${firstMarker(await terminalRows(page))}`);
  }

  await page.close();
  pages.pop();
}
