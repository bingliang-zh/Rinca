import { afterAll, beforeAll, expect, it } from 'vitest';
import { startChatPagingEnvironment, waitFor, type ChatPagingEnvironment } from './harness/chat-paging.js';
import type { Page } from 'playwright';
// Hermetic regression for the duplicated-messages-at-the-top bug: a Fleet
// chat pane on a long conversation of SHORT user/assistant pairs (each
// assistant reply also carries a tool call) scrolled upward page after page
// rendered duplicated blocks once the reader reached the very beginning —
// the transcript's activity group and reply bubble for one message shared a
// React key, so the keyed diff of a prepended older page misplaced copies in
// the DOM. The fixture is scripted through the real Go gateway's production
// paging; a host-side Chromium drives the real pane.
//
// The contract is a census: at the top the rendered log must hold exactly
// one bubble and one activity group per transcript turn (600 user bubbles,
// 600 assistant bubbles, 600 activity groups) and must begin with the first
// message. Pre-fix the pane carried 700+ stray activity copies on this
// fixture.

const TURNS = 600;
let env: ChatPagingEnvironment;

afterAll(async () => {
  await env?.stop();
});

beforeAll(async () => {
  env = await startChatPagingEnvironment('chat-scroll-top');
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/device.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
});

it('renders every message exactly once after scrolling a long pane to the very top', async () => {
  const { workspaces } = await (await fetch(`${env.base}/api/fleet/workspaces`)).json();
  const workspaceName = workspaces.length
    ? workspaces[0].name as string
    : (await (await fetch(`${env.base}/api/fleet/workspaces`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).json() as { name: string }).name;
  const page: Page = await env.browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(`${env.base}/app/fleet`);
    await page.getByRole('button', { name: workspaceName, exact: true }).first().click();
    await page.waitForSelector('[data-pane-view-trigger]', { timeout: 60_000 });
    await page.click('[data-pane-view-trigger]');
    await page.getByRole('option', { name: 'Sessions' }).click();
    await page.waitForSelector('[data-session-open]', { timeout: 60_000 });
    await page.click('[data-session-open]');
    await page.waitForSelector('[data-chat-log] [data-agent-message]', { timeout: 60_000 });

    // Page upward until the first bubble stops changing: the beginning is
    // reached and every older page has been prepended.
    let stable = 0, first = '';
    for (let round = 0; round < 100 && stable < 4; round++) {
      await page.evaluate(() => { const log = document.querySelector('[data-chat-log]'); if (log) log.scrollTop = 0; });
      await page.waitForTimeout(800);
      const after = await page.evaluate(() => (document.querySelector('[data-chat-log] article[data-agent-message]')?.textContent ?? '').slice(0, 12));
      stable = after && after === first ? stable + 1 : 0;
      first = after;
    }
    expect(first, 'upward scroll reached the beginning of the transcript').toMatch(/^user?u0/);

    const census = await page.evaluate(() => {
      const log = document.querySelector('[data-chat-log]')!;
      const contents = [...log.querySelectorAll(':scope > article[data-agent-message] [data-chat-content]')]
        .map(element => (element.textContent ?? '').match(/^([ua])(\d+)/)?.[0] ?? null);
      const counts = new Map<string, number>();
      for (const label of contents) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
      return {
        userBubbles: log.querySelectorAll(':scope > article[data-agent-message="user"]').length,
        assistantBubbles: log.querySelectorAll(':scope > article[data-agent-message="assistant"]').length,
        activities: log.querySelectorAll(':scope > details.fleet-chat-activity').length,
        firstBubble: contents[0] ?? null,
        // The reported symptom verbatim: the SAME message rendered side by
        // side twice (…u1 a1 u1 a1 u2 a2…).
        adjacentDuplicates: contents.filter((label, index) => label !== null && label === contents[index + 1]),
        multiplied: [...counts].filter(([, count]) => count > 1).slice(0, 8),
      };
    });
    expect(census.firstBubble, 'the log begins with the first message, not a stray copy').toBe('u0');
    expect(census.userBubbles, 'one user bubble per turn').toBe(TURNS);
    expect(census.assistantBubbles, 'one assistant bubble per turn').toBe(TURNS);
    // Two activity groups per turn: the reply bubble sits between the
    // assistant's tool call and its result, splitting the collapsed tool
    // activity into exactly two groups — a deterministic census the
    // duplicate-key bug inflated on every prepend. Pre-fix this fixture
    // rendered 1314 groups where 1200 belong.
    expect(census.activities, 'no stray activity copies survive a prepend walk to the top').toBe(2 * TURNS);
    expect(census.adjacentDuplicates, 'no message renders twice back to back').toEqual([]);
    expect(census.multiplied, 'no message appears more than once').toEqual([]);
  } finally {
    await page.close();
  }
});
