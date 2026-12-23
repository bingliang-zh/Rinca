import type { ComponentProps } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { agentApi } from '../storybookAgentApi.js';
import { all, must, one, captureInRunner, settleTerminal } from '../acceptance';
import { ACCENT_PRESETS, applyAppearance } from '../../../../web/app/src/theme';

/* Chat in both renderers: the two modes must stay distinguishable without
   printed role labels, and switching modes must never lose what was typed. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Chat',
  args: { view: 'chat', width: 900, height: 480, sessionCount: 3 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

export const WideBubbles = { args: { width: 1040 }, tags: ['!test'] };
export const NarrowBubbles = { args: { width: 420 }, tags: ['!test'] };

/* Both renderers stay mounted and one is hidden, so the field a gesture
   targets is whichever composer is actually shown. */
const input = () => all<HTMLTextAreaElement>('[data-chat-composer] textarea').find(field => field.offsetParent);
const type = async (text: string) => {
  const field = must(input(), 'visible composer');
  await userEvent.clear(field);
  await userEvent.type(field, text);
};

export const ModesReadDifferentlyAndKeepTheDraft = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelector('[data-agent-message=user] .chat-content')).toBeTruthy());

    await captureInRunner('[data-pane]', 'chat-rich');

    await type('Keep this draft across modes');
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(one('.xterm-rows').textContent).toContain('Layout review'));
    one<HTMLTextAreaElement>('.xterm-helper-textarea').blur();
    await settleTerminal();
  await captureInRunner('[data-pane]', 'chat-tui');
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await settleTerminal();
  await captureInRunner('[data-pane]', 'chat-restored-draft');
  },
};

export const UserBubbleFollowsAccent = {
  args: { width: 660, sessionCount: 1 },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const workspace = one<HTMLElement>('[data-workspace-story]', canvasElement);
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousAppearance = root.dataset.appAppearance;
    try {
      await waitFor(() => one('[data-agent-message=user] .chat-content', workspace));
      applyAppearance('dark');
      workspace.style.setProperty('--accent', ACCENT_PRESETS[0].hex);
      await captureInRunner('[data-pane]', 'dark-pink');
      workspace.style.setProperty('--accent', ACCENT_PRESETS[1].hex);
      await captureInRunner('[data-pane]', 'dark-lime');
      applyAppearance('light');
      await captureInRunner('[data-pane]', 'light-lime');
    } finally {
      workspace.style.removeProperty('--accent');
      root.style.cssText = previousStyle;
      if (previousAppearance === undefined) delete root.dataset.appAppearance;
      else root.dataset.appAppearance = previousAppearance;
    }
  },
};

/* Slash text is not intercepted by the Hub any more: upstream owns every
   command, so it lands as a user turn and an agent reply in both renderers. */
export const ASlashTurnReachesTheAgent = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await type('/model');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(all('[data-chat-rich] [data-agent-message=user]').some(row => (row.textContent ?? '').includes('/model'))).toBe(true));
    await waitFor(() => expect(all('[data-chat-rich] [data-agent-message=assistant]').some(row => (row.textContent ?? '').includes('Storybook fixture reply'))).toBe(true));
    await captureInRunner('[data-pane]', 'chat-slash-turn-rich');

    // The terminal renderer reads the same transcript.
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(one('.xterm-rows').textContent).toContain('/model'));
    one<HTMLTextAreaElement>('.xterm-helper-textarea').blur();
    await settleTerminal();
  await captureInRunner('[data-pane]', 'chat-slash-turn');
  },
};

export const ChatSurvivesANarrowPane = {
  args: { width: 328, height: 96 },
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await captureInRunner('[data-pane]', 'chat-narrow');
  },
};



export const ModeSwitchKeepsTheDraft = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await type('Draft survives switching modes');
    await captureInRunner('[data-pane]', 'mode-switch-rich-draft');
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(one('.xterm-rows').textContent).toContain('Layout review'));
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await captureInRunner('[data-pane]', 'mode-switch-restored-draft');
  },
};

/* A working Pi holds nothing back here: the bug was in who owns the keyboard
   after Rich → TUI → Rich. The last click had been the mode button, so the
   next keystrokes reached the pane instead of the composer and were lost.
   Typing now continues the draft without another click. */
export const ModeSwitchHandsTheKeyboardToTheComposer = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await type('Draft before the switch');
    one<HTMLButtonElement>('[data-pane-mode]').click();
    // Terminal paint can lag the mode switch under parallel screenshot capture.
    await waitFor(() => expect(one('.xterm-rows').textContent).toContain('Layout review'), { timeout: 10_000 });
    one<HTMLButtonElement>('[data-pane-mode]').click();
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(input()));
    await userEvent.keyboard(' and typing continues right away');
    await waitFor(() => expect(input()?.value).toBe('Draft before the switch and typing continues right away'));
    await captureInRunner('[data-pane]', 'mode-switch-composer-keystrokes');
  },
};

/* Live-report regression: a device gateway older than the Hub rejects a
   prompt while Pi is streaming, and the Hub can only answer
   `outcome_unknown`. The pane must warn and keep the typed text: clearing
   the draft there swallows what the user entered. */
export const UnknownSendOutcomeKeepsTheDraft = {
  args: { piState: true, staleGatewayPrompt: true },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => expect(input()?.disabled).toBe(false));
    await type('steer while the stale gateway is busy');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(within(canvasElement).getByRole('alert').textContent).toMatch(/outcome is unknown/i));
    await waitFor(() => expect(input()?.value).toBe('steer while the stale gateway is busy'));
    await captureInRunner('[data-pane]', 'unknown-send-outcome-keeps-draft');
  },
};

/* The header billboard is shared by Chat and TUI, but the terminal renderer
   used to read the session snapshot once at mount: a Pi rename (auto-rename
   or /name inside the terminal) left the TUI pane's title stale while the
   Chat pane followed it. The header must update in both modes. */
export const TuiRenameFollowsTheSharedHeader = {
  args: { view: 'tui', sessionCount: 1, piState: true },
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(one('[data-pane-state]').getAttribute('aria-label')).toContain('Layout review'));
    await captureInRunner('[data-pane]', 'tui-rename-before');
    // The rename arrives only through the session change stream; the session
    // list is not notified, so a pane can follow it solely via its own watch.
    const session = (await (await fetch('/__mock/gateway/sessions', { headers: { 'X-Runtime-Id': 'managed' } })).json()).sessions[0].id;
    await fetch(`/__mock/gateway/sessions/${session}/rename`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Runtime-Id': 'managed' }, body: JSON.stringify({ title: 'Renamed by Pi' }) });
    await waitFor(() => expect(one('[data-pane-state]').getAttribute('aria-label')).toContain('Renamed by Pi'));
    await settleTerminal();
    await captureInRunner('[data-pane]', 'tui-rename-after');
    // The component capture deliberately waits for the initial terminal replay.
    // Request a fresh fixture frame for the page without typing a command:
    // the standalone preview captured the terminal after the rename arrived.
    await agentApi('', 'managed').terminalInput(session, '', undefined);
    await waitFor(() => {
      if (!one('.xterm-rows').textContent?.includes('Renamed by Pi')) throw new Error('Waiting for renamed terminal frame');
    });
    await settleTerminal();
  },
};
