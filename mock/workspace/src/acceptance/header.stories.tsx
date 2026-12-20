import type { ComponentProps } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { one, resizeWorkspace, captureInRunner, withAppearance } from '../acceptance';

/* Pane-header snapshots in both app appearances. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Pane Header',
  args: { view: 'chat', width: 900, height: 480, sessionCount: 3 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

export const OneControlFamily = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelectorAll('[data-pane-mode]').length).toBe(1));
    await withAppearance('dark', async () => {
      await captureInRunner('[data-testid="pane-header"]', 'header-family-dark');
    });
    await withAppearance('light', async () => {
      await captureInRunner('[data-testid="pane-header"]', 'header-family-light');
    });
  },
};

export const RetireOrderAtEveryWidth = {
  args: { width: 330 },
  tags: ['test'],
  play: async () => {
    for (const [width, retired] of [
      [330, []], [300, ['paneHistory']], [230, ['paneHistory', 'paneSplit']],
      [200, ['paneHistory', 'paneState', 'paneSplit']],
      [150, ['paneHistory', 'paneState', 'paneMode', 'paneSplit']],
    ] as Array<[number, string[]]>) {
      await resizeWorkspace(width);
      await waitFor(() => expect(document.querySelector('[data-pane-view-trigger]')).toBeTruthy());
      if (!retired.length) {
        expect(document.querySelector('[data-pane-overflow]')).toBeNull();
        await captureInRunner('[data-testid="pane-header"]', `header-width-${width}`);
        continue;
      }
      one<HTMLButtonElement>('[data-pane-overflow]').click();
      await waitFor(() => expect(document.querySelector('[data-pane-header-panel]')).toBeTruthy());
      const panel = one<HTMLElement>('[data-pane-header-panel]');
      expect([...panel.children].map(child => Object.keys((child as HTMLElement).dataset)[0])).toEqual(retired);
      await captureInRunner('[data-testid="pane-header"]', `header-width-${width}`);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await waitFor(() => expect(document.querySelector('[data-pane-header-panel]')).toBeNull());
    }
  },
};

export const ChatHeaderStatesTheModelPair = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => expect(canvasElement.querySelector('[data-pane-state]')?.getAttribute('aria-label')).toMatch(/gpt-6\.1-sol.*high/));
    await captureInRunner('[data-testid="pane-header"]', 'header-model-pair');
  },
};

export const SplitOuterEdgeTooltip = {
  args: { lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const button = await within(canvasElement).findByRole('button', { name: 'New pane right' });
    const group = button.closest('[data-pane-split-group]')!;
    const box = group.getBoundingClientRect();
    const x = box.right - 2, y = box.top + box.height / 2;
    const target = document.elementFromPoint(x, y);
    if (target) await userEvent.hover(target);
    await captureInRunner('[data-workspace-story]', 'split-outer-edge-tooltip');
  },
};

export const ZoomedSplitIcons = {
  args: { lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const button = await within(canvasElement).findByRole('button', { name: 'New pane right' });
    const controls = button.closest<HTMLElement>('[data-pane-split]')!;
    // CSS zoom exercises Chromium's layout rounding, unlike a transform scale.
    // Give the zoomed controls room without changing the pane's layout width.
    one<HTMLElement>('[data-testid="pane-header"]', canvasElement).style.flexBasis = '110px';
    controls.style.zoom = '4.75';
    await captureInRunner(controls, 'zoomed-split-icons');
  },
};

export const SplitStaysOutOfHistory = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelector('[data-pane-split] button')).toBeTruthy());
    const back = one<HTMLButtonElement>('[data-pane-history-action]');
    expect(back.disabled).toBe(true);
    await captureInRunner('[data-pane]', 'split-history-before');
    one<HTMLButtonElement>('[data-pane-split] [data-axis=v] button:nth-child(2)').click();
    await waitFor(() => expect(document.querySelectorAll('[data-pane]').length).toBe(2));
    expect(one<HTMLButtonElement>('[data-pane-history-action]').disabled).toBe(true);
    await captureInRunner('[data-pane]', 'split-history-after');
  },
};

export const LeafNavigationAcrossViewsAndSplit = {
  args: { lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => expect(canvasElement.querySelector('[data-pane-split] button')).toBeTruthy());
    one<HTMLButtonElement>('[data-pane-split] [data-axis=v] button:nth-child(2)', canvasElement).click();
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-pane]')).toHaveLength(2));
    const panes = canvasElement.querySelectorAll<HTMLElement>('[data-pane]');
    await within(panes[1]).findByText('Work MacBook');
    await captureInRunner('[data-workspace-story]', 'leaf-navigation-split');
    one<HTMLButtonElement>('[data-pane-view-trigger]', panes[1]).click();
    (await within(document.body).findByRole('option', { name: 'Sessions' })).click();
    await waitFor(() => expect(within(panes[1]).getByRole('combobox', { name: 'Pane view' })).toHaveTextContent('Sessions'));
    await captureInRunner(panes[1], 'leaf-navigation-sessions');
    one<HTMLButtonElement>('[data-pane-history-action]', panes[1]).click();
    await within(panes[1]).findByText('Work MacBook');
    await captureInRunner(panes[1], 'leaf-navigation-history');
  },
};
