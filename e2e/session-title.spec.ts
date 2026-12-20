import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { startSessionTitleEnvironment, waitFor, type SessionTitleEnvironment } from './harness/session-title.js';
import type { Page } from 'playwright';
// Hermetic end-to-end for Fleet session titles with the REAL stack: a clean
// container runs the real hub (serving the real built /app SPA), the real
// gateway and real Pi workers whose turns stream against a local fixture
// model. A host-side Chromium drives the real app over the real Fleet
// WebSocket — the same title code paths as production, no LLM anywhere.
//
// It locks the two title regressions at the layer the owner actually hits:
//  1. /name inside the Pi TUI must update the shared pane header billboard:
//     the one session change stream the pane owns has to carry the rename.
//     The new value is also re-read through the plain HTTP snapshot, so the
//     assertion cannot pass on a UI-local guess.
//  2. A draft pane that creates its first session must resolve that session's
//     title through the runtime that created it; before the fix its header
//     was stranded on the raw session id forever.

let env: SessionTitleEnvironment;
const pages: Page[] = [];

afterEach(async (context) => {
  // A browser that fails an assertion should still show what it saw.
  for (const [index, page] of pages.entries()) {
    if (page.isClosed()) continue;
    const tag = `${context.task.name.replace(/\W+/g, '-')}-${index}`;
    console.log(`UI dump for ${tag}:`, (await page.evaluate(() => document.body.innerText)).slice(0, 800).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `/tmp/session-title-failure-${tag}.png` });
  }
});

beforeAll(async () => {
  env = await startSessionTitleEnvironment();
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/gateway.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
});

afterAll(async () => {
  await env?.stop();
});

const RENAMED = 'Session Renamed By Pi';
const DRAFT_RENAMED = 'Draft Session Renamed By Pi';

/** A fleet key with no workspaces lands on an empty list: create one, like
 *  the first-run UI does, so the default pane tree exists for both scenarios. */
async function ensureWorkspace(): Promise<string> {
  const { owner } = await env.readJson<{ owner: string }>('/tmp/keys.json');
  const { workspaces } = await (await fetch(`${env.base}/api/fleet/workspaces`, {
    headers: { authorization: `Bearer ${owner}` },
  })).json();
  if (workspaces.length) return workspaces[0].name;
  const created = await (await fetch(`${env.base}/api/fleet/workspaces`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: '{}',
  })).json();
  return created.name;
}

async function openApp(workspaceName: string): Promise<Page> {
  const { owner } = await env.readJson<{ owner: string }>('/tmp/keys.json');
  const page = await env.browser.newPage({ viewport: { width: 1600, height: 1000 } });
  pages.push(page);
  // ?key= bootstraps the app's stored API key (web/app/src/api.ts loadToken).
  await page.goto(`${env.base}/app/fleet?key=${encodeURIComponent(owner)}`);
  await page.getByRole('button', { name: workspaceName, exact: true }).first().click();
  await page.waitForSelector('[data-pane-view-trigger]', { timeout: 60_000 });
  return page;
}

/** Type into the focused Pi terminal and submit; the terminal line is read
 *  back right before Enter, so a garbled first line fails loudly. */
async function typeInTerminal(page: Page, command: string): Promise<void> {
  const terminal = page.locator('[data-pi-terminal] .xterm-helper-textarea');
  await terminal.waitFor({ timeout: 60_000 });
  // A freshly opened terminal streams Pi's boot output (tools being fetched)
  // for a while; keystrokes before the prompt settles get garbled.
  await page.waitForTimeout(10_000);
  await terminal.focus();
  await page.keyboard.press('Enter'); // drop any partial line from boot noise
  await page.keyboard.type(command, { delay: 12 });
  await page.waitForTimeout(500);
  const line = await page.evaluate(() => [...document.querySelectorAll('[data-pi-terminal] .xterm-rows > div')]
    .map(row => row.textContent ?? '').join('\n'));
  expect(line).toContain(command);
  await page.keyboard.press('Enter');
}

async function showSessions(page: Page) {
  await page.click('[data-pane-view-trigger]');
  await page.getByRole('option', { name: 'Sessions' }).click();
}

async function showDevices(page: Page) {
  await page.click('[data-pane-view-trigger]');
  await page.getByRole('option', { name: 'Devices' }).click();
}

it('follows a Pi /name rename made in the TUI into the shared pane header', async () => {
  const workspaceName = await ensureWorkspace();
  const { owner } = await env.readJson<{ owner: string }>('/tmp/keys.json');
  const { session } = await env.readJson<{ session: string }>('/tmp/expected.json');
  const auth = { authorization: `Bearer ${owner}` };

  // The fabricated session is reachable through the device API and starts
  // untitled: the header must show the untitled label, never a raw id.
  const snapshot = async (deviceId: string) =>
    (await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}`, { headers: auth })).json();
  const deviceWithSession = async (): Promise<string> => {
    const { devices } = await (await fetch(`${env.base}/api/fleet/devices`, { headers: auth })).json();
    for (const device of devices as { id: string }[]) {
      const list = await fetch(`${env.base}/api/fleet/devices/${device.id}/sessions`, { headers: auth }).then(r => r.json()).catch(() => null);
      if (list?.sessions?.some((item: { id: string }) => item.id === session)) return device.id;
    }
    throw Error('fabricated session not listed yet');
  };
  const deviceId = await waitFor(deviceWithSession, 'session listed on the device', 120_000);
  expect((await snapshot(deviceId)).name ?? '').toBe('');

  const page = await openApp(workspaceName);
  // Open the fabricated session like an owner would: Sessions view, first row.
  await showSessions(page);
  await page.waitForSelector('[data-session-open]', { timeout: 60_000 });
  await page.click('[data-session-open]');
  await page.waitForFunction(() => (document.querySelector('[data-pane-state]')?.getAttribute('aria-label') ?? '').includes('New session'),
    undefined, { timeout: 60_000 });

  // Switch the pane to the native terminal and run Pi's /name there: this is
  // the documented rename route (spec 64), driven through the terminal-input
  // stream exactly like a keyboard in front of the pane.
  await page.click('[data-pane-mode]');
  await typeInTerminal(page, `/name ${RENAMED}`);

  // Source of truth first: Pi persisted the name and the hub snapshot has it.
  await waitFor(async () => {
    const detail = await snapshot(deviceId);
    if (detail.name === RENAMED) return detail;
    throw Error(`snapshot name is ${JSON.stringify(detail.name)}`);
  }, 'Pi /name reaches the hub snapshot', 60_000);

  // The user-visible contract: the header followed without a reload or a
  // mode switch, carried only by the pane's session change stream...
  await page.waitForFunction(title => (document.querySelector('[data-pane-state]')?.getAttribute('aria-label') ?? '').includes(title),
    RENAMED, { timeout: 60_000 });
  // ...and the Sessions list (the other read path, a per-device list refresh)
  // names the same session the same way.
  await showSessions(page);
  await page.waitForFunction(title => [...document.querySelectorAll('[data-session-open]')]
    .some(row => row.textContent?.includes(title)), RENAMED, { timeout: 60_000 });
  await page.close();
});

it('shows the adopted title of a draft-created session instead of its raw id', async () => {
  const workspaceName = await ensureWorkspace();
  const page = await openApp(workspaceName);
  // Start a fresh session from the device card: the pane becomes a draft chat
  // with no session id yet, created on the first send. (The pane may still sit
  // in the Sessions view left by the other scenario; the picker resets it.)
  await showDevices(page);
  await page.waitForSelector('[data-device-new-session]', { timeout: 60_000 });
  await page.click('[data-device-new-session]');
  const editor = page.locator('[data-chat-composer] textarea');
  await editor.waitFor({ timeout: 60_000 });
  await editor.click();
  await page.keyboard.type('Summarize the fixture reply');
  await page.keyboard.press('Enter');
  // The composer clears only once the send is accepted by the real Pi.
  await page.waitForFunction(() => (document.querySelector('[data-chat-composer] textarea') as HTMLTextAreaElement | null)?.value === '',
    undefined, { timeout: 120_000 });
  // The adopted header resolves the new session through its creating runtime:
  // the untitled label, never a raw UUID (the pre-fix symptom).
  await page.waitForFunction(() => {
    const label = document.querySelector('[data-pane-state]')?.getAttribute('aria-label') ?? '';
    return label.includes('New session') && !/[0-9a-f]{8}-[0-9a-f]{4}/.test(label);
  }, undefined, { timeout: 60_000 });

  // Let the fixture turn finish so the next line is a command, not steering.
  await env.exec('curl -fsS -X POST http://127.0.0.1:5100/finish');

  // Same rename route as the other scenario; this time it must land in the
  // header of a pane whose runtime binding came from adoption, not from
  // opening an existing session.
  await page.click('[data-pane-mode]');
  await typeInTerminal(page, `/name ${DRAFT_RENAMED}`);
  await page.waitForFunction(title => (document.querySelector('[data-pane-state]')?.getAttribute('aria-label') ?? '').includes(title),
    DRAFT_RENAMED, { timeout: 120_000 });
  await page.close();
});
