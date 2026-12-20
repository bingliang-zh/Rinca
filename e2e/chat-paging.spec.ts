import { afterAll, beforeAll, expect, it } from 'vitest';
import { startChatPagingEnvironment, waitFor, type ChatPagingEnvironment } from './harness/chat-paging.js';
import type { Page } from 'playwright';
// Hermetic end-to-end for Fleet chat upward scroll with the REAL stack: a
// clean container runs the real hub (serving the real built /app SPA) and a
// mock Fleet device that speaks the real gateway protocol with the real
// gateway RPC layer and its production message pagination, over a scripted
// transcript. A host-side Chromium drives the real Fleet UI.
//
// It locks the reported regression at the layer the user hit it: after a
// session compaction rebuilds the transcript, the chat pane was stranded —
// upward scroll reached only a few messages before the top and every page
// came back "Invalid cursor" forever. Here a /compact prompt lands while the
// pane holds the pagination cursor a head page of a long session always
// carries; afterwards the reader must still be able to scroll all the way to
// the summary message the compacted transcript begins with.

let env: ChatPagingEnvironment;
const pages: Page[] = [];

afterAll(async () => {
  await env?.stop();
});

beforeAll(async () => {
  env = await startChatPagingEnvironment();
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/device.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
});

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

async function showSessions(page: Page) {
  await page.click('[data-pane-view-trigger]');
  await page.getByRole('option', { name: 'Sessions' }).click();
}

/** Pull the transcript to its top: pin the scroll to zero, let the pane page
 *  an older slice in, and repeat until the first bubble stops changing (the
 *  beginning is reached, or the pane has stopped accepting older pages). */
async function scrollToTranscriptTop(page: Page): Promise<string> {
  let first = '', stable = 0;
  for (let round = 0; round < 40; round++) {
    const before = await page.evaluate(() => document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '');
    await page.evaluate(() => { const log = document.querySelector('[data-chat-log]'); if (log) log.scrollTop = 0; });
    await page.waitForTimeout(1500);
    const after = await page.evaluate(() => document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '');
    stable = after && after === before ? stable + 1 : 0;
    first = after;
    if (stable >= 3) break;
    // A pane stuck on a dead cursor shows the device's rejection verbatim;
    // that is the exact user-visible symptom — bail out on it loudly enough
    // for the failure dump to capture the stranded state.
    const stuck = await page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].some(a => a.textContent?.includes('Invalid cursor')));
    if (stuck) return `${after} [[error: Invalid cursor]]`;
  }
  return first;
}

it('keeps upward chat scroll reachable across a session compaction', async () => {
  const workspaceName = await ensureWorkspace();
  const { owner } = await env.readJson<{ owner: string }>('/tmp/keys.json');
  const { session } = await env.readJson<{ session: string }>('/tmp/expected.json');
  const auth = { authorization: `Bearer ${owner}` };
  const deviceId = await waitFor(async () => {
    const { devices } = await (await fetch(`${env.base}/api/fleet/devices`, { headers: auth })).json();
    if (!devices?.length) throw Error('no devices onboarded');
    return devices[0].id;
  }, 'mock device onboarding');
  const snapshot = (before?: string) => fetch(
    `${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    { headers: auth }).then(async r => {
    const body = await r.json();
    if (!r.ok) throw Error(`snapshot HTTP ${r.status}: ${JSON.stringify(body).slice(0, 160)}`);
    return body as { messages: Array<{ id: string; text: string }>; before: string | null };
  });

  // The transcript is long enough that the head snapshot pages: the pane
  // opens deep and its held `before` cursor addresses a position deep in the
  // message list — the state a compaction invalidates.
  const head = await waitFor(async () => {
    const page = await snapshot();
    if (!page.messages.length) throw Error('session snapshot empty');
    return page;
  }, 'head snapshot');
  expect(head.before, 'the long transcript pages from its head').not.toBe(null);
  expect(Number(head.messages[0].id), 'the pane opens deep in the history').toBeGreaterThan(300);

  const page = await openApp(workspaceName);
  await showSessions(page);
  await page.waitForSelector('[data-session-open]', { timeout: 60_000 });
  await page.click('[data-session-open]');
  await page.waitForSelector('[data-chat-log] [data-agent-message]', { timeout: 60_000 });

  // Upward scroll works before the compaction: one pin-to-zero must page an
  // older slice in (the first bubble changes). The bubble text is a mid-message
  // slice at the head, so assert on size, not content.
  const opened = await page.evaluate(() => document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '');
  expect(opened.length, 'the pane opens on a large message slice').toBeGreaterThan(1000);
  await page.evaluate(() => { const log = document.querySelector('[data-chat-log]'); if (log) log.scrollTop = 0; });
  await page.waitForFunction(started => (document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '') !== started,
    opened, { timeout: 30_000 });

  // Pi compacts the session mid-read: the transcript is rebuilt to a fresh
  // summary plus tail, invalidating the cursor the pane holds. Delivered
  // through the real prompt route so the change event reaches the pane like
  // an auto-compaction would.
  const prompt = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}/prompt`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ message: '/compact' }),
  });
  expect(prompt.status).toBe(200);
  await waitFor(async () => {
    const pageAfter = await snapshot();
    if (pageAfter.messages.every(message => Number(message.id) <= 24)) return pageAfter;
    throw Error(`compaction not visible yet: first id ${pageAfter.messages[0]?.id}`);
  }, 'compacted transcript on the hub');

  // The user contract: scrolling to the very top must now reach the summary
  // the compacted transcript begins with. Pre-fix this strand — the pane
  // re-served only a few messages above the viewport and then errored
  // "Invalid cursor" forever — so this wait is the regression's red line.
  const top = await scrollToTranscriptTop(page);
  expect(top).toContain('Compacted summary');
  expect(top).not.toContain('Invalid cursor');
  // And the pane healed quietly: no stale error banner in sight.
  const alerts = await page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map(a => a.textContent ?? ''));
  expect(alerts.filter(text => text.includes('Invalid cursor'))).toEqual([]);
  await page.close();
});
