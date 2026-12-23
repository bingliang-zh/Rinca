import type { ComponentProps } from 'react';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { expect, userEvent, waitFor } from 'storybook/test';
import { all, captureInRunner, capturePage, frame, one, settle } from '../acceptance';

/* What a pane shows: one picker that names the view, content that fills the
   pane it is given, and titles that stay readable at any width. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Pane Views',
  args: { view: 'sessions', width: 328, height: 480, sessionCount: 6 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};
const optionNamed = (pattern: RegExp) => {
  const option = all<HTMLElement>('[role="option"]').find(candidate => pattern.test(candidate.textContent ?? ''));
  if (!option) throw new Error(`no option matching ${pattern}`);
  return option;
};

export const PickerOffersChatOnce = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelector('[data-session-open]')).toBeTruthy());
    await userEvent.click(one<HTMLElement>('[data-session-open]'));
    await waitFor(() => expect(document.querySelector('[data-chat-composer] textarea')).toBeTruthy());

    const openPicker = async () => {
      await userEvent.click(one<HTMLButtonElement>('[data-pane-view-trigger]'));
      await waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeTruthy());
      await userEvent.keyboard('{ArrowUp}');
      one<HTMLButtonElement>('[data-pane-view-trigger]').blur();
      await settle();
    };
    await openPicker();
    await captureInRunner('[data-testid="workspace-pane"]', 'views-picker');
    // The picker dismisses itself on window resize. Restore the same state
    // if switching to the reference viewport dismissed it.
    await capturePage(async () => {
      await frame();
      if (!document.querySelector('[role="listbox"]')) await openPicker();
    });
  },
};

export const ContentFillsItsPane = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelectorAll('[data-session-open]').length).toBe(6));
    const pane = one<HTMLElement>('[data-testid="workspace-pane"]').getBoundingClientRect();
    const content = one<HTMLElement>('[data-session-list]').getBoundingClientRect();
    expect(content.width).toBe(pane.width);
    expect(content.bottom).toBe(pane.bottom);
    expect(content.height).toBeGreaterThan(0);
    await captureInRunner('[data-testid="workspace-pane"]', 'views-content');
  },
};

export const EmptyStatesCenter = {
  args: { sessionCount: 0, view: 'sessions', deviceCount: 0 },
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelector('[data-session-list][data-empty] > div:first-child')).toBeTruthy());

    // An empty pane says how to start, not that a search failed.

    one<HTMLButtonElement>('[data-pane-view-trigger]').click();
    await frame();
    optionNamed(/设备|Devices/).click();
    await waitFor(() => expect(document.querySelector('[data-device-connect]')).toBeTruthy());
    await waitFor(() => expect(document.querySelector('[data-device-body][data-empty-state] > p')).toBeTruthy());

    // Connect explains itself per platform, so the command follows the choice.
    one<HTMLButtonElement>('[data-device-connect]').click();
    await waitFor(() => expect(document.querySelector('[data-modal]')).toBeTruthy());
    all<HTMLButtonElement>('[data-modal] [role="group"] button').find(button => button.textContent === 'Windows')?.click();
    await waitFor(() => expect(one<HTMLTextAreaElement>('[data-modal] textarea').value).toContain('connect.ps1'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => expect(document.querySelector('[data-modal]')).toBeNull());
    await settle();
    await captureInRunner('[data-testid="workspace-pane"]', 'views-empty');
  },
};
