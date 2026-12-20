import { afterAll, beforeAll, expect, it } from 'vitest';
import { startChatPagingEnvironment, waitFor, type ChatPagingEnvironment } from './harness/chat-paging.js';
import type { Page } from 'playwright';
// Hermetic end-to-end for the “a day-long session never opens in Fleet”
// incident: opening a session in the web app spun forever. The chain was a
// gateway that asked its worker for the WHOLE transcript on every snapshot —
// on a ~40 MB session the JSON round trip alone outran the hub's 15-second
// device RPC timeout, the reply failed, and the pane retried into an eternal
// spinner.
//
// The mock device plays both parts: a ~12 MB transcript whose newest window
// is small (the shape of a session that has been working all day), and a
// 16-second stall on any full-list question — the serialization cost of the
// real worker, just past the hub timeout. A gateway that regresses to
// full-list fetches therefore reproduces the user-visible hang, not just a
// wire-protocol deviation.
//
// It locks the fix at three layers: the REST snapshot answers fast and
// newest-first; the device only ever sees byte-budgeted window questions;
// and a real Chromium pane shows the fresh tail of the conversation instead
// of a spinner.

let env: ChatPagingEnvironment;
const pages: Page[] = [];

afterAll(async () => {
  await env?.stop();
});

beforeAll(async () => {
  env = await startChatPagingEnvironment('chat-open-large');
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/device.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
});

it('opens a day-long session in Fleet without spinning, and pages it with windows only', async () => {
  const { session } = await env.readJson<{ session: string }>('/tmp/expected.json');
  // Auth-off container Hub (spec 63): the fixture device is bound to the
  // Hub's trusted-LAN identity, so these reads are credential-free.
  const deviceId = await waitFor(async () => {
    const { devices } = await (await fetch(`${env.base}/api/fleet/devices`, {})).json();
    if (!devices?.length) throw Error('no devices onboarded');
    return devices[0].id;
  }, 'mock device onboarding');

  // Layer 1 — the REST snapshot a pane-open issues must answer well inside
  // the hub's own device timeout and carry the newest content first. A
  // gateway that asks the mock for the full list eats the 16-second stall
  // and this wait fails on timeout, exactly like the user's spinner.
  const openedAt = Date.now();
  const head = await waitFor(async () => {
    const response = await fetch(
      `${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}`,
      {});
    if (!response.ok) throw Error(`snapshot HTTP ${response.status}`);
    const body = await response.json() as { messages: Array<{ id: string; text: string }>; before: string | null };
    if (!body.messages.length) throw Error('snapshot empty');
    return body;
  }, 'head snapshot of the large session', 20_000);
  expect(Date.now() - openedAt, 'the head snapshot beats the device RPC timeout').toBeLessThan(15_000);
  expect(head.before, 'the 12 MB transcript still pages for the browser').not.toBe(null);
  expect(head.messages.at(-1)!.text, 'the pane opens on the fresh tail').toContain('the fresh tail reply');
  expect(Number(head.messages[0].id), 'the head opens deep, not at the very beginning').toBeGreaterThan(20);

  // Layer 2 — the wire contract: every messages question the gateway asked
  // carried byte-budget parameters. One parameterless question from a
  // gateway release means the full-transcript regression is back.
  type Call = { paged: boolean; before?: number; maxBytes?: number };
  const calls = await waitFor(async () => {
    const recorded = await env.readJson<Call[]>('/tmp/messages-calls.json');
    if (!recorded.length) throw Error('the gateway has not asked for messages yet');
    return recorded;
  }, 'gateway messages questions recorded on the device');
  expect(calls.every(call => call.paged), `the gateway must never ask for the whole transcript: ${JSON.stringify(calls.filter(call => !call.paged))}`).toBe(true);
  expect(calls.every(call => Number.isSafeInteger(call.maxBytes) && call.maxBytes! > 0), 'every window question carries a byte budget').toBe(true);

  // Layer 3 — the user-visible contract in a real Chromium: clicking the
  // session shows its newest messages, no error banners, no spinner state.
  const workspaceName = await (async () => {
    // The SPA and the fixture workspace both live on the trusted-LAN identity.
    const { workspaces } = await (await fetch(`${env.base}/api/fleet/workspaces`, {})).json();
    if (workspaces.length) return workspaces[0].name as string;
    const created = await (await fetch(`${env.base}/api/fleet/workspaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    return created.name as string;
  })();
  const page = await env.browser.newPage({ viewport: { width: 1600, height: 1000 } });
  pages.push(page);
  await page.goto(`${env.base}/app/fleet`);
  await page.getByRole('button', { name: workspaceName, exact: true }).first().click();
  await page.waitForSelector('[data-pane-view-trigger]', { timeout: 60_000 });
  await page.click('[data-pane-view-trigger]');
  await page.getByRole('option', { name: 'Sessions' }).click();
  await page.waitForSelector('[data-session-open]', { timeout: 60_000 });
  await page.click('[data-session-open]');
  await page.waitForSelector('[data-chat-log] [data-agent-message]', { timeout: 60_000 });
  const visible = await page.evaluate(() =>
    [...document.querySelectorAll('[data-chat-log] [data-agent-message]')].map(bubble => bubble.textContent ?? '').join('\n'));
  expect(visible, 'the opened pane shows the newest reply of the session').toContain('the fresh tail reply');
  const alerts = await page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map(a => a.textContent ?? ''));
  expect(alerts.filter(text => text.includes('Invalid cursor') || text.includes('unavailable')), 'opening must not raise device errors').toEqual([]);
  // Upward scroll still works on the large transcript: one pin-to-zero pages
  // an older slice in (the first bubble changes).
  const opened = await page.evaluate(() => document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '');
  await page.evaluate(() => { const log = document.querySelector('[data-chat-log]'); if (log) log.scrollTop = 0; });
  await page.waitForFunction(started => (document.querySelector('[data-chat-log] [data-agent-message]')?.textContent ?? '') !== started,
    opened, { timeout: 30_000 });
  await page.close();
});
