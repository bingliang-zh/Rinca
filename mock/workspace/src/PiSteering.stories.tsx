import { useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { createDraftStore } from '../../../web/app/src/fleet/views/draftStore';
import ChatRichView from '../../../web/app/src/fleet/views/ChatRich';
import ChatTUIView from '../../../web/app/src/fleet/views/ChatTUI';
import chatStyles from '../../../web/app/src/Chat.module.css';

/* A running Pi holds messages typed into it (for example confirmed with Enter
   in the Pi TUI) in its steering/follow-up queues. Chat must show them as
   pending in both renderers until Pi consumes them. */
function Preview({ mode = 'chat' }: { mode?: 'chat' | 'tui' }) {
  const [draft] = useState(createDraftStore);
  const Renderer = mode === 'tui' ? ChatTUIView : ChatRichView;
  return <LangProvider><div data-pi-steering className={chatStyles.root} style={{ width: 720, height: 480, maxWidth: '100%' }}>
    <Renderer session="preview" draft={draft} send={() => {}} busy
      error="" notice="" commands={[]} hasOlder={false} loadOlder={() => {}}
      messages={[{ id: '1', role: 'user', text: 'Refactor the retry loop' }, { id: '2', role: 'assistant', text: 'Working on it — the loop now backs off exponentially.', model: 'gpt-6.2-sol', e2eMs: 9200 }]}
      queued={{ steering: ['Also check the failing auth test before you finish'], followUp: [] }} />
  </div></LangProvider>;
}

function NativeTurnPreview() {
  const [draft] = useState(createDraftStore);
  const [streaming, setStreaming] = useState(true);
  const [steering, setSteering] = useState<string[]>([]);
  return <LangProvider><div data-pi-native-turn className={chatStyles.root} style={{ width: 720, height: 480, maxWidth: '100%' }}>
    <ChatRichView session="preview" draft={draft}
      send={text => { setSteering(messages => [...messages, text]); draft.set(''); }}
      streaming={streaming} busy={false} interrupt={streaming ? () => setStreaming(false) : undefined}
      error="" notice="" commands={[]} hasOlder={false} loadOlder={() => {}}
      messages={[{ id: '1', role: 'user', text: 'Review the retry loop (sent from Pi TUI)' }]}
      queued={{ steering, followUp: [] }} />
  </div></LangProvider>;
}

export default { title: 'App/Fleet/Chat/Steering Queue', component: Preview,
  args: { mode: 'chat' }, argTypes: { mode: { control: 'inline-radio', options: ['chat', 'tui'] } } };

export const QueuedRich = {
  tags: ['test'],
  play: async () => captureInRunner('[data-pi-steering]', 'steering-queue-rich'),
};

export const ChatDuringNativeTurn = {
  render: () => <NativeTurnPreview />,
  argTypes: { mode: { control: false } },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const field = await canvas.findByRole('textbox', { name: 'Message' });
    await canvas.findByText(/^working…$/i, { selector: '[data-chat-status] span' });
    await captureInRunner('[data-pi-native-turn]', 'native-turn-working');

    const message = 'Also check the failing auth test';
    await userEvent.type(field, `${message}{Enter}`);
    await canvas.findByText(message);
    await captureInRunner('[data-pi-native-turn]', 'chat-message-queued');

    await userEvent.type(field, 'Draft stays after Escape{Escape}');
    await captureInRunner('[data-pi-native-turn]', 'native-turn-interrupted');
  },
};

export const QueuedTui = {
  render: () => <Preview mode="tui" />,
  argTypes: { mode: { control: false } },
  tags: ['test'],
  play: async () => captureInRunner('[data-pi-steering]', 'steering-queue-tui'),
};
