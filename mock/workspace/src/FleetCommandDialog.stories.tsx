import { userEvent, within } from 'storybook/test';
import ConnectDialog from '../../../web/app/src/fleet/views/ConnectDialog';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { captureInRunner, capturePage, screenshotViewport } from './acceptance';

export default { title: 'App/Fleet/Command dialog' };

function preview(mode: 'enroll' | 'upgrade') {
  return <LangProvider>
    <ConnectDialog close={() => {}} mode={mode} origin="https://hub.example.test" />
  </LangProvider>;
}

export const CreateToken = {
  render: () => preview('enroll'),
  tags: ['test'],
  play: async () => {
    await within(document.body).findByRole('dialog');
    await captureInRunner('[data-modal]', 'fleet-create-token');
    await capturePage('viewport');
  },
};

export const Enroll = {
  render: () => {
    // The enrollment dialog mints a one-time token; stub the mint so the
    // captured command is deterministic.
    const original = window.fetch;
    window.fetch = (input, init) => new URL(input instanceof Request ? input.url : input, window.location.href)
      .pathname.endsWith('/enrollments')
      ? Promise.resolve(Response.json({ token: 'a'.repeat(43) }))
      : original.call(window, input, init);
    return preview('enroll');
  },
  tags: ['test'],
  play: async () => {
    await within(document.body).findByRole('dialog');
    await userEvent.click(await within(document.body).findByRole('button', { name: 'Create enrollment token' }));
    await within(document.body).findByDisplayValue(/\| TOKEN=/);
    await captureInRunner('[data-modal]', 'fleet-enroll-command');
    await capturePage('viewport');
  },
};

export const UpgradeNarrow = {
  render: () => preview('upgrade'),
  tags: ['test'],
  play: async () => {
    await screenshotViewport(380, 700);
    await within(document.body).findByRole('dialog');
    await captureInRunner('[data-modal]', 'fleet-upgrade-command-narrow');
    await userEvent.click(await within(document.body).findByRole('button', { name: 'Windows' }));
    await captureInRunner('[data-modal]', 'fleet-upgrade-windows-command-narrow');
    await capturePage('viewport', 380, 700);
  },
};
