import { userEvent, waitFor, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview from './WorkspacePreview';
import type { WorkspacePreviewArgs } from './WorkspacePreview';

/* Regression: switching appearance with the real topbar toggle must re-theme
   the open slash-command palette. The topbar and the Fleet ThemeProvider used
   to keep private per-hook copies of the app appearance, so toggling
   light→dark left the workspace wrapper on data-theme="light": in dark mode
   the palette kept light tokens (pale selection bar, dark text) and
   "/model  Select model (opens selector UI)" became unreadable. This story
   mounts the real hub shell (Layout + FleetPage) with two live chat panes,
   runs /model, and flips the theme with the real switch, capturing the
   palette in both appearances. */
export default {
  title: 'App/Fleet/Chat/Palette theme switch',
  args: { hubShell: true, replyNotification: true, entry: '/fleet?workspace=ws-yagi',
    width: 1160, height: 520, lang: 'en', deviceCount: 1, sessionCount: 0, modelCount: 4 },
  render: (args: WorkspacePreviewArgs) => <WorkspacePreview {...args} />,
};

export const SlashPaletteSurvivesThemeToggle = {
  globals: { appearance: 'light' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    // Wait until the fixture chat has settled in both panes; the panes
    // remount when the fixture key lands and early keystrokes get wiped.
    try {
      await waitFor(() => { if (!canvasElement.textContent?.includes('The app compiles')) throw Error('fixture chat not settled'); }, { timeout: 10_000 });
    } catch (error) {
      console.log('DEBUG canvas text:', canvasElement.textContent?.slice(0, 400));
      throw error;
    }
    const [input] = await canvas.findAllByRole('textbox', { name: 'Message' });
    await input.click();
    await userEvent.type(input, '/model');
    await canvas.findByRole('listbox', { name: 'Commands' }, { timeout: 10_000 });
    // The light-mode palette as the user saw it working: both texts legible.
    await captureInRunner('[data-pane]', 'palette-light');

    // The real topbar switch, not a helper: the regression lived between two
    // independent readers of the app appearance.
    const toggle = canvasElement.querySelector<HTMLElement>('.appearance-toggle button, .appearance-toggle input, .appearance-toggle [role="switch"]');
    if (!toggle) throw new Error('missing the topbar appearance switch');
    await userEvent.click(toggle);
    // The palette stays open across the toggle and must repaint fully dark.
    await canvas.findByRole('listbox', { name: 'Commands' }, { timeout: 10_000 });
    await captureInRunner('[data-pane]', 'palette-dark-after-toggle');
  },
};
