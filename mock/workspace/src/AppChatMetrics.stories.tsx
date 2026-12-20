import { ChatMockPage } from '../../../web/app/src/ChatMockPage';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';

export default { title: 'App/Chat/Metrics and Sources' };

/** Static regression case for long chats, source lists, and metric wrapping. */
export const MetricsAndSources = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByText(/SOURCES/).length).toBeGreaterThan(0);
    await expect(canvas.getAllByText(/First token in/).length).toBeGreaterThan(0);
    await captureInRunner('[data-chat-mock]', 'app-chat-metrics-and-sources');
  },
  render: () => <LangProvider><ChatMockPage /></LangProvider>,
};
