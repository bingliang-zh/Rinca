import { KnobSwitch } from '@hub/shared';
import type { ChatDisplayMode } from './chatSession';

export function ChatDisplayToggle({ displayMode, setDisplayMode, t }: {
  displayMode: ChatDisplayMode;
  setDisplayMode: (mode: ChatDisplayMode) => void;
  t: (key: string) => string;
}) {
  const isMarkdown = displayMode === 'markdown';
  return <div className="chat-display-floating" data-placement="bottom-right" data-display-mode={displayMode}
    data-thumb-label={isMarkdown ? 'MD' : 'TXT'}>
    <KnobSwitch size="wide" checkedSide="right" checked={isMarkdown}
      onToggle={next => setDisplayMode(next ? 'markdown' : 'raw')}
      label={t('chat.display.toggle')}
      title={`${t('chat.display.group')}: ${t(isMarkdown ? 'chat.display.markdown' : 'chat.display.raw')}`}
      icon="TXT" checkedIcon="MD" />
  </div>;
}
