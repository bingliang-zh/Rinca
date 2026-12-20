import type { CSSProperties, ReactNode } from 'react';
import { PageBody } from '@hub/shared';
import { ChatMessageContent } from './ChatMessageContent';
import { isSafePublicSourceUrl } from './chat/agentSources';
import { useT } from './i18n/i18n';
import type { AgentHistorySource } from './chat/agentTypes';
import type { ChatResponseMetadata } from './chat/types';
import chatStyles from './Chat.module.css';
import data from './ChatMockPage.data.json';

type MockTurn = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  metadata?: ChatResponseMetadata;
  sources?: AgentHistorySource[];
};

const { labels, turns } = data as { labels: { caption: string }; turns: MockTurn[] };

function messageSurfaceStyle(role: 'user' | 'assistant'): CSSProperties {
  return {
    '--chat-message-bg': `var(--chat-${role}-message-bg)`,
    '--chat-message-fg': `var(--chat-${role}-message-fg)`,
    '--chat-message-border': `var(--chat-${role}-message-border)`,
  } as CSSProperties;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatRate(value: number): string {
  return value >= 100 ? Math.round(value).toString() : value.toFixed(1);
}

function TurnMetrics({ metadata }: { metadata: ChatResponseMetadata }) {
  const parts: string[] = [];
  if (metadata.ttftMs !== null) parts.push(`First token in ${formatDuration(metadata.ttftMs)}`);
  if (metadata.decodeTokensPerSecond !== null) parts.push(`Decode ${formatRate(metadata.decodeTokensPerSecond)} tok/s`);
  else if (metadata.decodeCharsPerSecond !== null) parts.push(`Decode ${formatRate(metadata.decodeCharsPerSecond)} chars/s`);
  return parts.length > 0 ? <span className="chat-meta-inline">{parts.join(' · ')}</span> : null;
}

function TurnSourcesBlock({ sources }: { sources: AgentHistorySource[] }): ReactNode {
  const t = useT();
  return (
    <div className="chat-sources-block">
      <div className="chat-sources-block-label">{t('chat.mock.sources', { n: sources.length })}</div>
      <ul className="chat-sources-list">
        {sources.map(source => (
          <li key={source.url} className="chat-source-item">
            {isSafePublicSourceUrl(source.url)
              ? <a href={source.url} target="_blank" rel="noopener noreferrer" className="chat-source-link">{source.title || source.url}</a>
              : <span className="chat-source-link chat-source-unsafe">{source.title || source.url}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Self-contained chat mock for typography and metric-row visual checks. */
export function ChatMockPage() {
  const t = useT();
  return (
    <PageBody isDocument={false}>
      <div className={`chat ${chatStyles.root}`} data-chat-mock="">
        <div className="chat-controls">
          <div className="chat-controls-fields">
            <div className="chat-opt">
              <span className="chat-opt-caption">{t('chat.mock.data')}</span>
              <span className="chat-role">{labels.caption}</span>
            </div>
          </div>
        </div>
        <div className="chat-messages-frame">
          <div className="chat-messages" data-chat-mock-messages="">
            {turns.map(turn => (
              <div className={`chat-bubble chat-${turn.role}`} key={turn.id}>
                <div className="chat-role">
                  <span>{turn.role}</span>
                  {turn.role === 'assistant' && turn.metadata && <TurnMetrics metadata={turn.metadata} />}
                </div>
                {turn.role === 'assistant' && turn.sources?.length
                  ? <TurnSourcesBlock sources={turn.sources} />
                  : null}
                <div className="chat-content chat-content-markdown" style={messageSurfaceStyle(turn.role)}>
                  <ChatMessageContent content={turn.content} markdown />
                </div>
              </div>
            ))}
          </div>
        </div>
        <form className="chat-input" aria-label={t('chat.mock.composer')}>
          <textarea className="chat-textarea" rows={3} readOnly value="This is a static mock composer." />
          <div className="chat-input-footer">
            <div className="chat-input-tools" />
            <div className="chat-actions">
              <button type="button" className="chat-send" disabled>MOCK</button>
            </div>
          </div>
        </form>
      </div>
    </PageBody>
  );
}
