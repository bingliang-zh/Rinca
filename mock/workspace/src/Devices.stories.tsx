import type { ComponentProps } from 'react';
import { expect as storyExpect, userEvent, waitFor, within } from 'storybook/test';
import WorkspacePreview from './WorkspacePreview.tsx';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import ConnectDialog from '../../../web/app/src/fleet/views/ConnectDialog.tsx';
import { captureInRunner, capturePage, runnerViewport } from './acceptance';

type Args = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Devices',
  args: { width: 700 },
  argTypes: { width: { control: { type: 'range', min: 220, max: 1000, step: 1 } } },
  render: (args: Args) => <WorkspacePreview view="devices" height={400} {...args} />,
};
export const Playground = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => storyExpect(canvasElement.querySelectorAll('[data-device-body] article[data-device-id]')).toHaveLength(3));
    await captureInRunner('[data-device-view]', 'devices-playground');
  },
};
export const SessionFlow = {
  render: () => <WorkspacePreview flow width={1000} height={520} sessionCount={0} />,
  parameters: { controls: { disable: true } },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => storyExpect(canvasElement.querySelector('[data-device-new-session]')).toBeTruthy());
    await captureInRunner('.ws', 'devices-session-flow-before');
    await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('[data-device-new-session]')!);
    await waitFor(() => storyExpect(canvasElement.querySelector('[data-chat-composer] textarea')).toBeTruthy());
    await captureInRunner('.ws', 'devices-session-flow');
  },
};

export const UnenrollInSplitWorkspace = {
  render: () => <WorkspacePreview hubShell width={1168} height={560} lang="en" deviceCount={1} sessionCount={0} />,
  parameters: { controls: { disable: true } },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1280, 800);
    const trigger = await within(canvasElement).findByRole('button', { name: 'Unenroll Work MacBook' });
    trigger.focus();
    trigger.click();
    await within(document.body).findByRole('dialog', { name: 'Unenroll device?' });
    // Include both panes and the Hub chrome so a pane-clipped backdrop fails the capture.
    await captureInRunner('[data-layout]', 'disconnect-over-split');
  },
};

export const GatewayUpgradableBadge = {
  render: () => <WorkspacePreview view="devices" deviceCount={2} upgradableDevice width={900} height={520} />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => storyExpect(canvasElement.querySelectorAll('[data-device-body] article[data-device-id]')).toHaveLength(2));
    await storyExpect(canvasElement.querySelectorAll('[data-gateway-upgradable]')).toHaveLength(1);
    await captureInRunner('[data-device-view]', 'devices-gateway-upgradable');
  },
  parameters: { controls: { disable: true } },
};

export const GatewayUpgradeDialogOverSplit = {
  render: () => <WorkspacePreview hubShell flow flowDevices deviceCount={1} sessionCount={0} upgradableDevice
    width={1168} height={560} lang="en" />,
  parameters: { controls: { disable: true } },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await runnerViewport(1280, 800);
    const trigger = await within(canvasElement).findByRole('button', { name: 'Gateway update available' });
    trigger.focus();
    trigger.click();
    await within(document.body).findByRole('dialog', { name: 'Upgrade device gateway' });
    // The command prints the hub origin, which is the dev server's port here and
    // changes per run. Mask the text: this capture is about the backdrop, not
    // about the URL inside the command.
    const command = document.querySelector<HTMLElement>('textarea[aria-label="Gateway upgrade command"]');
    if (command) command.style.color = 'transparent';
    // Include both panes and the Hub chrome so a pane-clipped backdrop fails the capture.
    await captureInRunner('[data-layout]', 'gateway-upgrade-over-split');
  },
};

export const EmptyFleet = {
  render: () => <WorkspacePreview view="devices" deviceCount={0} width={900} height={520} />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => storyExpect(canvasElement.querySelector('[data-device-body][data-empty-state]')).toBeTruthy());
    await storyExpect(canvasElement.querySelector('[data-device-connect]')).toBeTruthy();
    await captureInRunner('[data-device-view]', 'devices-empty-fleet');
  },
  parameters: { controls: { disable: true } },
};

export const PopulatedFleet = {
  render: () => <WorkspacePreview view="devices" deviceCount={3} width={900} height={520} />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await waitFor(() => storyExpect(canvasElement.querySelectorAll('[data-device-body] article[data-device-id]')).toHaveLength(3));
    await captureInRunner('[data-device-view]', 'devices-populated-fleet');
  },
  parameters: { controls: { disable: true } },
};

export const EnrollDeviceModal = {
  render: () => {
    // The enrollment dialog mints a one-time token (spec 63); stub the mint
    // so the captured command is deterministic and no storybook 404 occurs
    // (same pattern as FleetCommandDialog/Enroll).
    const original = window.fetch;
    window.fetch = (input, init) => new URL(input instanceof Request ? input.url : input, window.location.href)
      .pathname.endsWith('/enrollments')
      ? Promise.resolve(Response.json({ token: 'a'.repeat(43) }))
      : original.call(window, input, init);
    return <LangProvider><div className="ws" style={{ width: 900, height: 520 }}><ConnectDialog origin="https://hub.example.test" close={() => {}} /></div></LangProvider>;
  },
  tags: ['test'],
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog');
    await captureInRunner(dialog, 'devices-connect-modal-default');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create enrollment token' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Windows' }));
    await captureInRunner(dialog, 'devices-connect-modal-windows');
    await capturePage('viewport');
  },
  parameters: { controls: { disable: true } },
};
