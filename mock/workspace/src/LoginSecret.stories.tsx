import { userEvent, within } from 'storybook/test';
import { adminPassword, mockApiKey } from '../../../web/shared/src/standaloneSecret';
import { LoginPage } from '../../../web/app/src/LoginPage';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import shared from '../../../web/shared/src/styles.module.css';
import app from '../../../web/app/src/index.module.css';
import { captureInRunner } from './acceptance';

export default { title: 'Shared/Login secrets' };

export const AdminAndSettings = {
  tags: ['test'],
  render: () => <div className={shared.root}>
    <div data-login-fields style={{ width: 340, padding: 32, background: '#111', color: '#eee' }}>
      <label htmlFor="admin-password">Password</label>{adminPassword}
      <label htmlFor="cKey">API key</label>{mockApiKey}
    </div>
  </div>,
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText('Password'), 'demo');
    await captureInRunner('[data-login-fields]', 'masked');
    await userEvent.click(canvas.getByRole('button', { name: 'Show Password' }));
    await captureInRunner('[data-login-fields]', 'revealed');
  },
};

export const AppLogin = {
  tags: ['test'],
  render: () => <div className={`${shared.root} ${app.root}`} data-app-login>
    <LangProvider><LoginPage onSubmit={() => {}} /></LangProvider>
  </div>,
  play: async () => { await captureInRunner('[data-app-login] form', 'app-login'); },
};
