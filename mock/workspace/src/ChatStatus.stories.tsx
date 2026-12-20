import { useState, type CSSProperties } from 'react';
import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { createDraftStore } from '../../../web/app/src/fleet/views/draftStore';
import ChatRichView from '../../../web/app/src/fleet/views/ChatRich';
import chatStyles from '../../../web/app/src/Chat.module.css';

function Preview({ interruptible = false, draft, accent }: { interruptible?: boolean; draft?: string; accent?: string }) {
  const [store] = useState(() => createDraftStore(draft ?? (interruptible ? 'Keep this follow-up draft' : '')));
  const [interrupted, setInterrupted] = useState(false);
  const active = interruptible && !interrupted;
  return <LangProvider><div data-chat-status-preview className={chatStyles.root} style={{ width: 720, height: 480, maxWidth: '100%', '--accent': accent } as CSSProperties}>
    <ChatRichView session="preview" draft={store} send={() => {}} busy={false}
      error="" notice="" commands={[]} hasOlder={false} loadOlder={() => {}}
      waiting={active} streaming={active} interrupt={active ? () => setInterrupted(true) : undefined}
      status={interrupted ? { phase: 'idle' } : { phase: 'working', elapsedMs: 5000 }}
      context={{ tokens: 105_000, contextWindow: 1_000_000, percent: 10.5, estimated: true, autoCompactThresholdTokens: null }}
      pi={{ commands: [], diagnostics: '', events: [], usage: { input: 225_000, output: 42_000, cacheRead: 9_400_000, cacheWrite: 0, cost: 0 } }}
      selection={{ modelKey: 'GLM-5.3-Flash-EXL3', thinkingLevel: 'high' }}
      messages={[{ id: '1', role: 'user', text: 'Can you review this change?' }, { id: '2', role: 'assistant', text: 'I found one issue: the retry can run twice if the connection drops mid-request.' }]} />
  </div></LangProvider>;
}

export default { title: 'App/Fleet/Chat/Status Bar', component: Preview };
export const WorkingWithUsage = {
  tags: ['test'],
  play: async () => captureInRunner('[data-chat-status-preview]', 'chat-status'),
};

export const EscapeInterruptsPiAndKeepsTheDraft = {
  args: { interruptible: true },
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('textbox', { name: 'Message' }));
    await userEvent.keyboard('{Escape}');
    await captureInRunner('[data-chat-status-preview]', 'chat-escape-interrupted');
  },
};

export const UserInputUsesTheThemeAccent = {
  render: () => <div data-composer-theme-preview style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', width: 840, gap: 16 }}>
    <Preview accent="#7db5ff" />
    <Preview accent="#eb7cb0" />
  </div>,
  tags: ['test'],
  play: async () => captureInRunner('[data-composer-theme-preview]', 'chat-user-input-theme'),
};
