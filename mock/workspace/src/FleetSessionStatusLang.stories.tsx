import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview.tsx';
import { captureInRunner, settle } from './acceptance';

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
