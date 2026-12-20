import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview.tsx';
import { expect, waitFor } from 'storybook/test';
import { browser, captureInRunner, settle } from './acceptance';

/* The session list labels every row with t('fleet.status.' + status). One
   online device (the fixture keeps only the first device online when asked
   for one) and a three-step status plan mock exactly one session per state:
   idle, in progress (working), and done (completed). Each language captures
   its own golden so a missing dictionary entry — which renders the raw key
   in the row — is pinned in pixels, not just in a unit test. */
const args: WorkspacePreviewArgs = {
  view: 'sessions', width: 700, height: 420, deviceCount: 1, sessionCount: 3,
  statusPlan: ['idle', 'working', 'completed'],
};

export default {
  title: 'App/Fleet/SessionStatusLanguages',
  render: (a: WorkspacePreviewArgs) => <WorkspacePreview {...a} />,
};

export const EnglishStatuses = {
  args: { ...args, lang: 'en' as const },
  tags: ['test'],
  play: async () => {
    await settle();
    await captureInRunner('[data-session-group]', 'session-status-en');
  },
};

export const ChineseStatuses = {
  args: { ...args, lang: 'zh' as const },
  tags: ['test'],
  play: async () => {
    await settle();
    await captureInRunner('[data-session-group]', 'session-status-zh');
  },
};

/* The id hint is display:none until the row is hovered, so no status golden
   above ever shows it. This story parks the pointer (via CDP, so :hover is
   real) on the long-title row and captures the revealed UUID-shaped id at
   its true length: the hint, its dimming, the 26ch ellipsis, and the title
   yielding room to it are all pinned here. keepPointer stops the capture
   helper from parking the mouse away first. */
export const HoverShowsSessionId = {
  args: { ...args, lang: 'en' as const },
  tags: ['test'],
  play: async () => {
    if (!(globalThis as Record<string, unknown>).__vitest_worker__) return;
    await settle();
    await waitFor(() => expect(document.querySelectorAll('[data-session-open]')).toHaveLength(3));
    const row = document.querySelectorAll<HTMLElement>('[data-session-open]')[1];
    const { page } = await browser();
    await page.elementLocator(row).hover({ position: { x: 40, y: 8 } });
    await settle();
    await captureInRunner('[data-session-group]', 'session-hover-id', true);
  },
};
