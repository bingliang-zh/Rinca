import type { ComponentProps } from 'react';
import { expect, waitFor } from 'storybook/test';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { captureInRunner, capturePage, one, screenshotViewport, settle, withAppearance } from '../acceptance';

/* The app topbar in the product shell. The title and the controls belong on one
   row whenever they fit: the header is subtracted from a 100vh content column,
   so every wrapped row takes that height away from the workspace. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Topbar',
  args: { hubShell: true, entry: '/fleet', lang: 'en', width: 1200, height: 760, sessionCount: 0, deviceCount: 1 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

const topbar = () => one<HTMLElement>('[data-topbar]');
/* A wrapped row leaves no vertical overlap. The two boxes are read by whether
   they share any height rather than by their tops, which differ because the
   title box and the controls box are not the same height. */
const rows = () => {
  const title = one<HTMLElement>('[data-topbar-title]').getBoundingClientRect();
  const actions = one<HTMLElement>('[data-topbar-actions]').getBoundingClientRect();
  return title.top < actions.bottom && actions.top < title.bottom ? 1 : 2;
};
const controls = () => [...one<HTMLElement>('[data-topbar-actions]').children]
  .map(child => child.getBoundingClientRect()).filter(rect => rect.width);
const inside = () => {
  const bar = topbar().getBoundingClientRect();
  return controls().every(rect => rect.right <= bar.right + 1 && rect.bottom <= bar.bottom + 1);
};

/* A case names the phone it claims and a window narrow enough to be that phone,
   because the window is what turns the mobile block on. The header always spans
   its own content column, and below the breakpoint that column is the story's
   width arg; above it the sidebar shares the box, so only the span is claimed. */
async function shellTo(width: number, viewport: number) {
  await screenshotViewport(viewport, 820);
  await waitFor(() => expect(controls().length).toBeGreaterThan(0));
  await settle();
  const column = Math.round(one<HTMLElement>('[data-layout] > main').getBoundingClientRect().width);
  await waitFor(() => expect(Math.round(topbar().getBoundingClientRect().width)).toBe(column));
  if (matchMedia('(max-width: 768px)').matches)
    await waitFor(() => expect(column).toBe(width));
}

/* A forced full-width controls row is the case these two fail: the controls fit
   beside the title from 375px up, so a second row there is a layout decision
   that costs height, not a shortage of space. */
async function keepsOneRow(width: number, viewport: number) {
  await shellTo(width, viewport);
  await waitFor(() => expect(rows()).toBe(1));
  expect(topbar().getBoundingClientRect().height).toBeLessThan(52);
  expect(inside()).toBe(true);
  // Appearance is a Storybook global, so a capture pins it instead of inheriting
  // whichever theme the previous story left behind.
  await withAppearance('dark', () => captureInRunner('[data-topbar]', `topbar-one-row-${width}`));
  await capturePage('viewport', viewport, 820);
}

export const OneRowAtNarrowestPhoneThatFits = {
  args: { width: 375 }, tags: ['test'], play: () => keepsOneRow(375, 420),
};
export const OneRowAtSmallTabletWidth = {
  args: { width: 640 }, tags: ['test'], play: () => keepsOneRow(640, 700),
};
export const OneRowOnDesktop = {
  args: { width: 1000 }, tags: ['test'], play: () => keepsOneRow(1000, 1100),
};

/* Below the width where they fit the controls wrap inside the header rather than
   leaving it, so nothing is clipped and the title still reads. */
export const WrapsInsideTheHeaderBelowThat = {
  args: { width: 320 }, tags: ['test'],
  play: async () => {
    await shellTo(320, 360);
    await waitFor(() => expect(rows()).toBe(2));
    expect(inside()).toBe(true);
    await withAppearance('dark', () => captureInRunner('[data-topbar]', 'topbar-wrapped-320'));
    await capturePage('viewport', 360, 820);
  },
};
