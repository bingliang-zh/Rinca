import { within } from 'storybook/test';
import ConnectDialog from '../../../web/app/src/fleet/views/ConnectDialog';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { captureInRunner, screenshotViewport } from './acceptance';

export default { title: 'App/Fleet/Command dialog' };

function preview(mode: 'connect' | 'upgrade') {
  return <LangProvider>
    <ConnectDialog close={() => {}} mode={mode} origin="https://hub.example.test" />
  </LangProvider>;
}

export const Connect = {
  render: () => preview('connect'),
  tags: ['test'],
  play: async () => {
    await within(document.body).findByRole('dialog');
    await captureInRunner('[data-modal]', 'fleet-connect-command');
  },
};

export const UpgradeNarrow = {
  render: () => preview('upgrade'),
  tags: ['test'],
  play: async () => {
    await screenshotViewport(380, 700);
    await within(document.body).findByRole('dialog');
    await captureInRunner('[data-modal]', 'fleet-upgrade-command-narrow');
  },
};
