import { waitFor, within } from 'storybook/test';
import { captureInRunner, capturePage, click, one, settleTerminal, underRunner } from './acceptance';
import WorkspacePreview from './WorkspacePreview';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { createDraftStore } from '../../../web/app/src/fleet/views/draftStore';
import ChatRichView from '../../../web/app/src/fleet/views/ChatRich';
import ChatTUIView from '../../../web/app/src/fleet/views/ChatTUI';
import chatStyles from '../../../web/app/src/Chat.module.css';

function Preview({ mode = 'chat' }: { mode?: 'chat' | 'tui' }) {
  const Renderer = mode === 'tui' ? ChatTUIView : ChatRichView;
  return <LangProvider><div data-pi-messages className={chatStyles.root} style={{ width: 720, height: 480, maxWidth: '100%' }}>
    <Renderer session="preview" draft={createDraftStore()} send={() => {}} busy={false}
      error="" notice="" commands={[{ name: 'model', description: 'Select model', source: 'builtin', status: 'ready' }, { name: 'login', description: 'Configure provider authentication', source: 'builtin', status: 'unsupported' }, { name: 'goal', description: 'Set a goal', source: 'extension', status: 'ready' }, { name: 'review', description: 'Review changes', source: 'prompt', status: 'ready' }, { name: 'skill:review', description: 'Review with a skill', source: 'skill', status: 'ready' }]} hasOlder={false} loadOlder={() => {}}
      pi={{ sessionVersion: 3, commands: [{ name: 'skill:review', source: 'skill' }, { name: 'review', source: 'prompt' }, { name: 'goal', source: 'extension' }], diagnostics: 'Warning: No models available.', events: [] }}
      messages={[{ id: '1', role: 'user', text: 'Can you review this change?' }, { id: '2', role: 'assistant', text: 'I found one issue: the retry can run twice if the connection drops mid-request.', model: 'gpt-6.2-sol', thinkingLevel: 'high', e2eMs: 4820 }]} />
  </div></LangProvider>;
}

export default { title: 'App/Fleet/Chat/Message Types', component: Preview,
  args: { mode: 'chat' }, argTypes: { mode: { control: 'inline-radio', options: ['chat', 'tui'] } } };
export const InfoUserAssistant = {
  tags: ['test'],
  play: async () => captureInRunner('[data-pi-messages]', 'message-types'),
};

export const PiImagePreview = {
  render: () => <WorkspacePreview view="chat" width={720} height={540} sessionCount={1} lang="en" piImagePreview />,
  argTypes: { mode: { control: false } },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const waitForImage = () => waitFor(async () => {
      await one<HTMLImageElement>('[data-chat-renderer]:not([hidden]) [data-pi-image] img', canvasElement).decode();
    }, { timeout: 5000 });
    await waitForImage();
    await captureInRunner('[data-pane]', 'loaded-image');
    if (!underRunner) return;
    await capturePage();

    const tui = canvas.getByRole('button', { name: 'TUI mode' });
    await click(tui);
    await waitFor(() => {
      const terminal = one('.xterm-rows', canvasElement);
      if (!terminal.textContent?.includes('Here’s the app icon')) throw new Error('Waiting for the Pi terminal replay');
    });
    // The image preview repaints the terminal after the text arrives; a
    // capture taken mid-repaint freezes the replay at a load-dependent row.
    await settleTerminal(canvasElement);
    await captureInRunner('[data-pane]', 'tui-replay');
  },
};
