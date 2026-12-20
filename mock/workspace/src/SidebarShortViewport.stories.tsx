import type { ComponentProps } from 'react';
import { expect, waitFor } from 'storybook/test';
import WorkspacePreview from './WorkspacePreview.tsx';
import { captureInRunner, one, runnerViewport, settle, underRunner } from './acceptance';

/* The product sidebar at short browser heights. The nav list is longer than a
   500px-tall window, so the middle of the sidebar must take the squeeze: the
   nav scrolls and the brand and the version row stay rendered. The story runs
   in a 1000x500 viewport — the browser height from the report — and the shell
   box is 468px so the whole shell occupies the same box the real layout does
   at 100vh=500 (the story adds 16px of padding). The Repro story restores the
   pre-fix rules (flex:1 with an automatic min-height and no overflow) to keep
   the bug reproducible from a story URL. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Sidebar/Short Viewport',
  args: { hubShell: true, entry: '/fleet', lang: 'en', width: 1000, height: 468, sessionCount: 0, deviceCount: 1 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

const shell = () => one<HTMLElement>('.hub-shell-preview');
const nav = () => one<HTMLElement>('[data-side-nav]');
const version = () => one<HTMLElement>('[data-sidebar-version]');

/* A row is shown when its whole box sits inside the shell box; below it the
   page chrome ends and the row is off-screen, which is the bug. */
const insideShell = (el: HTMLElement) => {
  const host = shell().getBoundingClientRect(), box = el.getBoundingClientRect();
  return box.top >= host.top - 1 && box.bottom <= host.bottom + 1;
};

async function shellAtShortHeight() {
  await runnerViewport(1000, 500);
  await waitFor(() => expect(one<HTMLElement>('[data-sidebar-version]')).toBeTruthy());
  await waitFor(() => expect(one<HTMLElement>('[data-side-nav] a')).toBeTruthy());
  await settle();
}

export const VersionStaysVisibleAtShortHeight = {
  tags: ['test'],
  play: async () => {
    await shellAtShortHeight();
    // The nav absorbs the squeeze: it overflows and scrolls instead of pushing
    // the version row out of the shell.
    expect(nav().scrollHeight).toBeGreaterThan(nav().clientHeight);
    expect(getComputedStyle(nav()).overflowY).toBe('auto');
    expect(insideShell(version())).toBe(true);
    if (underRunner) await captureInRunner('[data-layout]', 'sidebar-500-fixed');
  },
};

export const ReproVersionHiddenAtShortHeight = {
  tags: ['test'],
  play: async () => {
    await shellAtShortHeight();
    const style = document.createElement('style');
    // Pre-fix rules: no min-height:0, no overflow, no flex-shrink:0 pinning.
    // !important keeps the override winning over the module stylesheet no
    // matter which order the two tags land in head.
    style.textContent = '[data-side-nav] { min-height: auto !important; overflow: visible !important; } '
      + '[data-sidebar-version], [data-sidebar-brand] { flex-shrink: 1 !important; }';
    document.head.append(style);
    try {
      await waitFor(() => expect(getComputedStyle(nav()).overflowY).toBe('visible'));
      // The bug: the unshrinkable nav pushes the version row below the shell.
      expect(insideShell(version())).toBe(false);
      if (underRunner) await captureInRunner('[data-layout]', 'sidebar-500-repro');
    } finally { style.remove(); }
  },
};
