import type { ComponentProps } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import WorkspacePreview from '../WorkspacePreview.tsx';
import { layoutUrl } from '../../../../web/app/src/fleet/api';
import { all, fill, frame, keyboard, must, one, openView, resizeWorkspace, settle, captureInRunner, withAppearance, runnerViewport } from '../acceptance';

/* The fleet surface: device rows that behave, one shared order across the two
   views that list devices, a board that stays a device-by-status grid, and a
   focus cue that only appears when there is more than one pane. */
type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Devices and Sessions',
  args: { view: 'devices', width: 900, height: 600, deviceCount: 3, sessionCount: 6 },
  render: (args: Args) => <WorkspacePreview {...args} />,
};

const nth = <T extends Element>(selector: string, index: number): T =>
  must(all<T>(selector)[index], `${selector}[${index}]`);

export const DeviceRowsStayEditableAndFullWidth = {
  tags: ['test'],
  play: async () => {
    await waitFor(() => expect(document.querySelectorAll('[data-device-body] article[data-device-id]').length).toBe(3));
    await resizeWorkspace(900);

    const card = nth<HTMLElement>('[data-device-body] article[data-device-id]', 1);
    const body = one<HTMLElement>('[data-device-body]');
    const bodyStyle = getComputedStyle(body);
    const contentWidth = body.clientWidth - parseFloat(bodyStyle.paddingLeft) - parseFloat(bodyStyle.paddingRight);
    expect(Math.abs(card.getBoundingClientRect().width - contentWidth)).toBeLessThanOrEqual(2);
    await captureInRunner('[data-device-view]', 'device-row-before-edit');
    const name = () => one<HTMLElement>('[data-device-rename]', card);
    const field = () => one<HTMLInputElement>('input', card);
    name().click();
    await frame();

    // Escape abandons the edit; Enter commits it and leaves the field.
    await fill(field(), 'Renamed by test');
    await captureInRunner('[data-device-view]', 'device-row-editing');
    await keyboard('{Escape}');
    await settle();

    name().click();
    await frame();
    await fill(field(), 'Renamed by test');
    await keyboard('{Enter}');
    await waitFor(() => expect(name().textContent).toBe('Renamed by test'));

    await captureInRunner('[data-device-view]', 'fleet-devices');
  },
};

export const OneOrderSharedByBothViews = {
  args: { sharedOrder: true, width: 1100, height: 600, lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement, step }: { canvasElement: HTMLElement; step: (label: string, run: () => Promise<void>) => Promise<void> }) => {
    const deviceRows = () => [...canvasElement.querySelectorAll<HTMLElement>('[data-device-body] article[data-device-id]')].map(row => row.dataset.deviceId);
    const boardRows = () => [...canvasElement.querySelectorAll<HTMLElement>('[data-kanban] > [data-device-lane]')].map(row => row.dataset.deviceId);
    await step('Both views start with the same device order', async () => {
      await waitFor(() => expect(deviceRows()).toHaveLength(3));
      await waitFor(() => expect(boardRows()).toEqual(deviceRows()));
    });
    await captureInRunner('.ws', 'device-order-before');
    await step('Move the first device to the end', async () => {
      const initial = deviceRows();
      const handle = within(canvasElement.querySelector<HTMLElement>('[data-device-body]')!).getByRole('button', { name: 'Reorder Work MacBook' });
      await userEvent.click(handle);
      await userEvent.keyboard('{End}');
      const reordered = [...initial.slice(1), initial[0]];
      await waitFor(() => expect(deviceRows()).toEqual(reordered));
      await waitFor(() => expect(boardRows()).toEqual(reordered));
      await captureInRunner('.ws', 'device-order-after');
    });
  },
};

export const BoardIsDeviceRowsAndStatusColumns = {
  args: { view: 'kanban', width: 1100, height: 600, sessionCount: 18 },
  tags: ['test'],
  play: async ({ canvasElement, step }: { canvasElement: HTMLElement; step: (label: string, run: () => Promise<void>) => Promise<void> }) => {
    const lanes = () => [...canvasElement.querySelectorAll<HTMLElement>('[data-device-lane]')];
    const order = () => lanes().map(lane => lane.dataset.deviceId);
    await step('Check device rows and status columns', async () => {
      await waitFor(() => expect(lanes()).toHaveLength(3));
      /* The board is its own scroll container, and when the content only just
         overflows the scrollbar comes and goes between runs, shifting every
         column by its width. Hide it for the capture: the layout under test is
         the device rows and status columns, not the scrollbar. */
      one<HTMLElement>('[data-testid="fleet-board"]').style.scrollbarWidth = 'none';
      for (const lane of lanes()) {
        const columns = [...lane.querySelectorAll<HTMLElement>('[data-board-column]')];
        expect(columns.map(column => column.getAttribute('aria-label'))).toEqual(
          [...canvasElement.querySelectorAll<HTMLElement>('[data-kanban-heading] h2')].map(heading => heading.textContent));
        // Spec 66: the device resolves one column per card; running is the
        // read-only lease mirror, the judgment columns accept drags.
        for (const [index, column] of ['todo', 'running', 'done'].entries()) {
          expect(columns[index].dataset.column).toBe(column);
          const writable = column !== 'running';
          for (const card of columns[index].querySelectorAll<HTMLElement>('[data-board-session]'))
            expect(card.draggable).toBe(writable);
        }
      }
    });
    await step('Reorder device lanes with a pointer drag', async () => {
      const initial = order();
      await userEvent.click(lanes()[0].querySelector<HTMLButtonElement>('[data-device-lane-toggle]')!);
      const source = lanes()[2].querySelector<HTMLElement>('[data-sort-handle]')!;
      const target = lanes()[0];
      const from = source.getBoundingClientRect(), to = target.getBoundingClientRect();
      await userEvent.pointer([{ target: source, coords: { clientX: from.x + 5, clientY: from.y + 12 }, keys: '[MouseLeft>]' },
        { target: source, coords: { clientX: from.x + 15, clientY: from.y + 22 } },
        { target, coords: { clientX: to.x + 40, clientY: to.y + 20 } }, { keys: '[/MouseLeft]' }]);
      await waitFor(() => expect(order()).toEqual([initial[2], initial[0], initial[1]]));
      // A pointer drag can leave :focus-visible on the sort handle, and the
      // browser decides per run whether it keeps focus after the lane moves.
      // The handle is chrome, not the layout under test, so it is masked.
      await settle();
      await captureInRunner('[data-testid="fleet-board"]', 'fleet-board-after-reorder', false, ['[data-sort-handle]']);
    });
  },
};

/* Capture the device view and the newly created session in both appearances. */
export const DeviceStartsAndDeletesItsSession = {
  args: { view: 'devices', width: 1000, height: 520, flow: true, sessionCount: 0, lang: 'en' },
  tags: ['test'],
  play: async () => {
    await runnerViewport(1100, 650);
    await waitFor(() => expect(document.querySelectorAll('[data-device-new-session]').length).toBeGreaterThan(0));
    for (const appearance of ['dark', 'light'] as const)
      await withAppearance(appearance, () => captureInRunner('.ws', `initial${appearance}`));
    one<HTMLButtonElement>('[data-device-new-session]').click();
    await waitFor(() => expect(document.querySelector('[data-chat-composer] textarea')).toBeTruthy());
    for (const appearance of ['dark', 'light'] as const)
      await withAppearance(appearance, () => captureInRunner('.ws', `created${appearance}`));
    await openView('Sessions');
    await waitFor(() => expect(document.querySelectorAll('[data-session-delete]').length).toBe(1));
    one<HTMLButtonElement>('[data-session-delete]').click();
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    await captureInRunner('[role="dialog"]', 'session-delete-confirmation');
    const dialog = within(document.body).getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => expect(document.querySelectorAll('[data-session-delete]').length).toBe(0));
    await captureInRunner('.ws', 'session-deleted');
  },
};

export const SessionPreparationStaysPaneLocal = {
  args: { view: 'devices', width: 1000, height: 520, flow: true, sessionCount: 0, prepare: 'error', lang: 'en' },
  tags: ['test'],
  play: async () => {
    await runnerViewport(1100, 650);
    await waitFor(() => expect(document.querySelectorAll('[data-device-new-session]').length).toBeGreaterThan(0));
    await captureInRunner('.ws', 'session-preparation-ready');
    one<HTMLButtonElement>('[data-device-new-session]').click();
    await waitFor(() => expect(document.querySelector('[data-pane-preparing="error"]')).toBeTruthy());
    await waitFor(() => expect(document.querySelector('[data-chat-log] [role="alert"]')?.textContent).toBe('Pi not ready'));
    expect([...all<HTMLButtonElement>('[data-pane-split] button')].every(button => !button.hasAttribute('disabled'))).toBe(true);
    await captureInRunner('.ws', 'session-preparation-error');
  },
};

export const TwoDevicesRemainInteractiveAndPersistHistory = {
  args: { view: 'sessions', width: 1000, height: 520, deviceCount: 2, sessionCount: 4, lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const groups = () => canvasElement.querySelectorAll<HTMLElement>('[data-session-group]');
    await waitFor(() => expect(groups()).toHaveLength(2));
    const names = [...groups()].map(group => group.getAttribute('aria-label'));
    await captureInRunner('.ws', 'two-device-sessions');
    const first = groups()[0].querySelector<HTMLButtonElement>('[data-session-open]')!;
    await userEvent.click(first);
    await waitFor(() => expect(canvasElement.querySelector('[data-chat-composer] textarea')).toBeTruthy());
    await captureInRunner('.ws', 'two-device-first-chat');
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('[data-pane-history-action]')!);
    await waitFor(() => expect(groups()).toHaveLength(2));
    expect([...groups()].map(group => group.getAttribute('aria-label'))).toEqual(names);
    await userEvent.click(groups()[1].querySelector<HTMLButtonElement>('[data-session-open]')!);
    await waitFor(() => expect(canvasElement.querySelector('[data-chat-composer] textarea')).toBeTruthy());
    await captureInRunner('.ws', 'two-device-second-chat');
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('[data-pane-history-action]')!);
    await waitFor(() => expect(groups()).toHaveLength(2));
    await userEvent.click(canvasElement.querySelectorAll<HTMLButtonElement>('[data-pane-history-action]')[1]);
    await waitFor(() => expect(canvasElement.querySelector('[data-chat-composer] textarea')).toBeTruthy());
    await waitFor(async () => {
      const document = await (await fetch(layoutUrl('workspaces/story-preview/pane-tree'))).json();
      expect(document.root.history.past.length).toBeGreaterThan(0);
      expect(document.root.runtime).toBe('00000000-0000-4000-8000-000000000002');
    }, { timeout: 10000 });
  },
};

const sessionCrudArgs = { view: 'sessions', width: 520, height: 360, deviceCount: 1, sessionCount: 1, lang: 'en' } as const;

export const SessionDeletionRejected = {
  args: { ...sessionCrudArgs, rejectSessionDeletion: true },
  tags: ['test'],
  play: async () => {
    const row = await within(document.body).findByRole('button', { name: 'Delete session: Layout review' });
    await userEvent.click(row);
    const dialog = await within(document.body).findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /^delete$/i }));
    await within(dialog).findByText('Session deletion rejected');
    await captureInRunner('[role="dialog"]', 'session-deletion-rejected');
  },
};

/* Two devices with forty-five sessions each: every device list paginates at
   ten per page on its own, so one device never starves the other. */
export const EachDeviceListPaginatesTenPerPage = {
  args: { view: 'sessions', width: 1000, height: 620, deviceCount: 2, sessionCount: 90, lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1100, 680);
    const groups = () => [...canvasElement.querySelectorAll<HTMLElement>('[data-session-group]')];
    const rows = (group: HTMLElement) => group.querySelectorAll('[data-session-row]');
    const pagerIn = (group: HTMLElement) => group.querySelector<HTMLElement>('[data-usage-pager]');
    const currentPage = (group: HTMLElement) => pagerIn(group)?.querySelector('[aria-current="page"]')?.textContent;
    const turn = (group: HTMLElement, label: string) => [...pagerIn(group)!.querySelectorAll<HTMLButtonElement>('button')]
      .find(node => node.textContent === label)!;
    await waitFor(() => expect(groups()).toHaveLength(2));
    await waitFor(() => expect(rows(groups()[0])).toHaveLength(10));
    await waitFor(() => expect(rows(groups()[1])).toHaveLength(10));
    // Each device owns its own Pager: the element is inside that device's
    // section, not a shared footer under the whole list.
    for (const group of groups()) expect(group.querySelectorAll('[data-usage-pager]')).toHaveLength(1);
    expect(canvasElement.querySelector('[data-session-list] > [data-usage-pager]')).toBeNull();
    // Both lists start on page 1 of their own five pages.
    expect(groups().map(currentPage)).toEqual(['1', '1']);
    const secondDeviceFirstRow = rows(groups()[1])[0].textContent;
    await settle();
    await captureInRunner('.ws', 'device-pager-both-page-1');
    // Turn only the first device's page.
    await userEvent.click(turn(groups()[0], 'Next ›'));
    await waitFor(() => expect(currentPage(groups()[0])).toBe('2'));
    expect(currentPage(groups()[1])).toBe('1');
    expect(rows(groups()[1])[0].textContent).toBe(secondDeviceFirstRow);
    expect(rows(groups()[1])).toHaveLength(10);
    await settle();
    await captureInRunner('.ws', 'device-pager-second-page');
  },
};

/* Edge case: a single device still paginates its own list at ten per page. */
export const SingleDeviceListPaginates = {
  args: { view: 'sessions', width: 1000, height: 620, deviceCount: 1, sessionCount: 45, lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1100, 680);
    const device = () => canvasElement.querySelector<HTMLElement>('[data-session-group]')!;
    const rows = () => device().querySelectorAll('[data-session-row]');
    const pager = () => device().querySelector<HTMLElement>('[data-usage-pager]')!;
    const currentPage = () => pager().querySelector('[aria-current="page"]')?.textContent;
    const turn = (label: string) => [...pager().querySelectorAll<HTMLButtonElement>('button')]
      .find(node => node.textContent === label)!;
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-session-group]')).toHaveLength(1));
    await waitFor(() => expect(rows()).toHaveLength(10));
    // The only device owns the only Pager, inside its own section.
    expect(canvasElement.querySelectorAll('[data-usage-pager]')).toHaveLength(1);
    expect(currentPage()).toBe('1');
    await settle();
    await captureInRunner('.ws', 'single-device-page-1');
    for (let page = 2; page <= 5; page++) {
      await userEvent.click(turn('Next ›'));
      await waitFor(() => expect(currentPage()).toBe(String(page)));
    }
    expect(rows()).toHaveLength(5);
    expect(turn('Next ›')).toHaveProperty('disabled', true);
    await settle();
    await captureInRunner('.ws', 'single-device-last-page');
  },
};

/* Edge case: short lists on every device keep the Pager out of the DOM. */
export const ShortDeviceListsHideThePager = {
  args: { view: 'sessions', width: 1000, height: 620, deviceCount: 2, sessionCount: 16, lang: 'en' },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1100, 680);
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-session-group]')).toHaveLength(2));
    // Eight sessions per device: one page each, so no Pager anywhere.
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-session-row]')).toHaveLength(16));
    expect(canvasElement.querySelectorAll('[data-usage-pager]')).toHaveLength(0);
    await settle();
    await captureInRunner('.ws', 'short-device-lists');
  },
};
