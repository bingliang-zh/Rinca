import type { ComponentProps } from 'react';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { expect, waitFor, within } from 'storybook/test';
import { browser, captureInRunner, capturePage, frame, one, openView, runnerViewport, settle, withAppearance } from '../acceptance';

/* The workspace inside the product: the Hub shell's own border language, the
   app's two appearances, both languages, and the compact layout that replaces
   the split tree with tabs. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Layout',
  args: { view: 'sessions', width: 1168, height: 560, hubShell: true, flow: true },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

export const HubShellSharesOneBorderLanguage = {
  tags: ['test'],
  play: async () => {
    await runnerViewport(1200, 650);
    await waitFor(() => expect(document.querySelector('[data-session-open]')).toBeTruthy());
    await waitFor(() => expect(document.querySelector('[data-device-id]')).toBeTruthy());
    await settle();
    await captureInRunner('[data-layout]', 'shell-hub');
    await capturePage('viewport');
  },
};

// The visual runner captures the accent line; the browser regression checks the native cursor.
export const DividerHover = {
  tags: ['test'],
  args: { lang: 'en', sessionCount: 0, deviceCount: 1 },
  parameters: {
    docs: { description: { story: 'In Yagi, hover the vertical divider for the column-resize cursor. Switch to Maria and hover the horizontal divider for the row-resize cursor. Check the line and the 2px on either side: both should show the resize cursor and an accent divider. Move away to clear the hover state.' } },
  },
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    if (!(globalThis as Record<string, unknown>).__vitest_worker__) return;
    await runnerViewport(1280, 800);
    await focusLowerLeft(canvasElement);
    const divider = within(canvasElement).getByRole('separator', { name: 'Resize columns' });
    const { width, height } = divider.getBoundingClientRect();
    // Hit the 2px extension on the upper half, away from the lower-left focus frame.
    const { page } = await browser();
    await page.elementLocator(divider).hover({ position: { x: width / 2 - 1.5, y: height / 4 } });
    await captureInRunner('[data-panes]', 'divider-hover', true);
  },
};

async function focusLowerLeft(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  const upperLeft = await canvas.findByRole('region', { name: /^Sessions$/ });
  within(upperLeft).getByRole('button', { name: 'New pane bottom' }).click();
  await waitFor(() => expect(canvasElement.querySelectorAll('[data-pane]')).toHaveLength(3));
  const selected = canvasElement.querySelectorAll<HTMLElement>('[data-pane]')[1];
  within(selected).getByRole('button', { name: 'Close pane' }).focus();
  await settle();
}

export const LowerLeftPaneFocus = {
  args: { lang: 'en', sessionCount: 0, deviceCount: 1 },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1280, 800);
    await focusLowerLeft(canvasElement);
    await captureInRunner('[data-panes]', 'lower-left-focus');
  },
};

export const CompactLayoutUsesFooterWithoutFrame = {
  args: { width: 480, height: 560 },
  tags: ['test'],
  play: async () => {
    await runnerViewport(1200, 650);
    await waitFor(() => expect(document.querySelector('[data-workspace-shell][data-compact]')).toBeTruthy());
    await waitFor(() => expect(document.querySelectorAll('[data-tab-id]').length).toBeGreaterThan(1));
    await waitFor(() => expect(document.querySelector('[data-session-open]')).toBeTruthy());
    await settle();
    await captureInRunner('[data-layout]', 'shell-compact-footer');
    await capturePage('viewport');
  },
};

/* LangProvider reads the language when it mounts, so one language is one story
   rather than a loop that silently keeps the first one. Both stories share the
   same captures, and each of them covers both appearances in place. */
type Lang = 'zh' | 'en';

/* Reproduce the board state used by the existing screenshot references. */
async function prepareBoard() {
  await waitFor(() => expect(document.querySelector('[data-kanban] [data-board-session]')).toBeTruthy());
  await settle();
  await openView('会话', 'Sessions');
  await waitFor(() => expect(document.querySelectorAll('[data-session-status=running]').length).toBeGreaterThan(0));
  one<HTMLElement>('[data-session-open]:has([data-session-status=running])').click();
  await waitFor(() => expect(document.querySelector('[data-chat-composer] textarea')).toBeTruthy());

  await openView('看板', 'Kanban');
  await waitFor(() => expect(document.querySelectorAll('[data-board-session]').length).toBeGreaterThan(0));
}

async function boardKeepsItsAppearance(lang: Lang) {
  await prepareBoard();
  for (const appearance of ['dark', 'light'] as const) {
    await withAppearance(appearance, async () => {
      await frame();

      await captureInRunner('[data-kanban]', `shell-board-${lang}-${appearance}`);
    });
  }
}

const boardArgs = { view: 'kanban', width: 900, height: 600, hubShell: false, flow: false, sessionCount: 6 };

export const BoardReadsChineseInBothAppearances = {
  args: { ...boardArgs, lang: 'zh' },
  tags: ['test'],
  play: () => boardKeepsItsAppearance('zh'),
};

export const BoardReadsEnglishInBothAppearances = {
  args: { ...boardArgs, lang: 'en' },
  tags: ['test'],
  play: () => boardKeepsItsAppearance('en'),
};

export const FocusFrameOnlyWithSeveralPanes = {
  args: { view: 'sessions', width: 1168, height: 560, hubShell: true, flow: false },
  tags: ['test'],
  play: async () => {
    await runnerViewport(1200, 650);
    await waitFor(() => expect(document.querySelectorAll('[data-session-open]').length).toBeGreaterThan(0));
    await settle();

    const frameCount = () => document.querySelectorAll('[data-pane-frame]').length;
    await captureInRunner('.ws', 'fleet-focus-frame-single');
    one<HTMLElement>('[data-pane-header]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    one<HTMLElement>('[data-session-open]').focus();
    await settle();

    one<HTMLButtonElement>('[data-pane-split] [data-axis=v] button:nth-child(2)').click();
    await waitFor(() => expect(frameCount()).toBe(1));
    await settle();
    await captureInRunner('.ws', 'fleet-focus-frame-multiple');
  },
};

export const NarrowSessionsAndFooter = {
  args: { view: 'sessions', width: 400, height: 480, sessionCount: 6, hubShell: false, flow: false },
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelectorAll('[data-session-open]')).toHaveLength(6));
    await expect(document.querySelector('[data-workspace-shell][data-compact]')).toBeTruthy();
    await captureInRunner('.ws', 'shell-narrow-sessions');
  },
};

export const PaneDragShowsEachDropHalf = {
  args: { view: 'sessions', width: 900, height: 560, hubShell: false, flow: false, lang: 'en' },
  tags: ['test'],
  play: async () => {
    await runnerViewport(1100, 700);
    await waitFor(() => expect(document.querySelector('[data-session-open]')).toBeTruthy());
    one<HTMLButtonElement>('[data-pane-split] [data-axis=v] button:nth-child(2)').click();
    await waitFor(() => expect(document.querySelectorAll('[data-pane]')).toHaveLength(2));
    const panes = [...document.querySelectorAll<HTMLElement>('[data-pane]')];
    const source = one<HTMLElement>('[draggable=true]', panes[0]);
    const target = panes[1], box = target.getBoundingClientRect(), transfer = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
    for (const [name, x, y] of [
      ['left', 0.05, 0.5], ['right', 0.95, 0.5], ['top', 0.5, 0.05], ['bottom', 0.5, 0.95],
    ] as const) {
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer,
        clientX: box.left + box.width * x, clientY: box.top + box.height * y }));
      await frame();
      await captureInRunner('.ws', `pane-drag-hover-${name}`);
    }
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
  },
};
