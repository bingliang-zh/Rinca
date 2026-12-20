import { useT } from '../../i18n/i18n';
import styles from '../styles/chatTui.module.css';
import sharedStyles from '../styles/shared.module.css';
import { Fragment, useMemo } from 'react';
import { useTranscriptScroll } from './useTranscriptScroll';
import CodeHighlight from '../../CodeHighlight';
import type { AgentMessage } from '../../harness/api';
import type { ChatRendererProps } from './ChatRich';
import ChatComposer from './ChatComposer';
import PiStartup from './PiStartup';
import { queuedMessages } from './queued';

/* The terminal renderer: the same transcript as the rich pane, read as plain
   lines. Tool activity collapses to its name so the log stays scannable. */
/* Role colours come from the module itself: a literal class name would not
   survive the module's own class hashing. */
const LINE_CLASSES: Record<string, string> = { user: styles.wht, assistant: styles.wht, toolResult: styles.cyn, tool: styles.cyn };

const lineClass = (role: string): string => LINE_CLASSES[role] ?? styles.dim;
const lineLabel = (role: string, t: (key: string) => string): string => role === 'user' ? '❯'
  : role === 'assistant' ? '·'
  : role === 'toolResult' || role === 'tool' ? `● ${t('fleet.tool')}` : role;

type TuiRow = { kind: 'message'; message: AgentMessage }
  | { kind: 'reasoning'; id: string; text: string }
  | { kind: 'activity'; id: string; messages: AgentMessage[] };

function tuiRows(messages: AgentMessage[]): TuiRow[] {
  const rows: TuiRow[] = [];
  for (const message of messages) {
    const isTool = ['toolResult', 'compaction'].includes(message.role) || Boolean(message.toolCalls?.length);
    const thinking = message.thinking?.trim() ?? '';
    const isReasoning = !isTool && message.role === 'assistant' && !message.text.trim() && Boolean(thinking);
    if (!isTool && !isReasoning && !message.text.trim() && !message.attachments?.length) continue;
    if (isTool) {
      const previous = rows.at(-1);
      if (previous?.kind === 'activity') previous.messages.push(message);
      else rows.push({ kind: 'activity', id: message.id, messages: [message] });
    } else if (isReasoning) rows.push({ kind: 'reasoning', id: message.id, text: thinking });
    else rows.push({ kind: 'message', message });
  }
  return rows;
}

/** Highlights fenced blocks while keeping surrounding prose in terminal style. */
function TerminalText({ text }: { text: string }) {
  const parts = Array.from(text.matchAll(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g));
  if (!parts.length) return <>{text}</>;
  const last = parts.at(-1)!;
  const after = text.slice((last.index ?? 0) + last[0].length);
  return <>{parts.map((match, index) => {
    const before = text.slice(index === 0 ? 0 : (parts[index - 1].index ?? 0) + parts[index - 1][0].length, match.index);
    return <Fragment key={match.index}>
      {before && <span className={styles.text}>{before}</span>}
      <pre className={styles.code}><CodeHighlight terminal code={match[2]} language={match[1]} /></pre>
    </Fragment>;
  })}{after && <span className={styles.text}>{after}</span>}</>;
}

export default function ChatTUIView({ session, draft, send, busy, disabled, waiting, error, notice, messages, queued, commands, hasOlder, loadOlder, pi }: ChatRendererProps) {
  const t = useT();
  const scroll = useTranscriptScroll(session, messages, loadOlder, hasOlder);
  const pending = queuedMessages(queued);
  // Rows depend on the message window only; a pane re-render must not redo
  // the grouping pass over the whole transcript.
  const rows = useMemo(() => tuiRows(messages), [messages]);

  return <div data-chat-tui className={styles.ct}>
    <ChatComposer terminal {...{ draft, send, busy, disabled, waiting, commands }}>
      <div className={styles.term} {...scroll}>
        <div className={`${styles.ln} ${styles.dim}`}>── {session ?? t('fleet.new_session')} ──</div>
        <PiStartup pi={pi} />
        {error && <div className={`${styles.ln} ${styles.red}`}>{error}</div>}
        {rows.map(row => {
          if (row.kind === 'message') {
            const entry = row.message;
            return <div key={entry.id} data-chat-line={entry.role} className={`${styles.ln} ${styles[entry.role] ?? ''} ${lineClass(entry.role)}`}
              role={['user', 'assistant'].includes(entry.role) ? 'group' : undefined}
              aria-label={entry.role === 'user' ? t('fleet.user') : entry.role === 'assistant' ? t('fleet.agent') : undefined}>
              <div className={styles.dim} aria-hidden={['user', 'assistant'].includes(entry.role) || undefined}>{lineLabel(entry.role, t)}</div>
              <div><TerminalText text={entry.text} /></div>
            </div>;
          }
          if (row.kind === 'reasoning') return <details key={row.id} className={styles.activity}>
            <summary>◆ {t('agent.reasoningSummary')}</summary>
            <div className={styles.activityBody}>{row.text}</div>
          </details>;
          const failed = row.messages.filter(message => message.isError).length;
          const operations = row.messages.flatMap(message => message.toolCalls ?? []);
          return <details key={row.id} className={styles.activity}>
            <summary>● {t('agent.toolsSummary', { count: operations.length || row.messages.length })}
              {failed > 0 && <span className={styles.failed}> · {t('agent.toolsFailed', { count: failed })}</span>}
            </summary>
            {row.messages.map(message => <div key={message.id} className={styles.activityBody}>
              {message.toolCalls?.map(call => <div key={call.id}>{call.name}</div>)}
              {message.text && <div>{message.text}</div>}
            </div>)}
          </details>;
        })}
        {pending.length > 0 && <div data-chat-queued role="list" aria-label={t('fleet.steering.section')} className={styles.dim}>
          {pending.map((text, index) => <div key={index} data-chat-queued-message role="listitem" data-chat-line="user"
            className={`${styles.ln} ${styles.wht}`} aria-label={`${t('fleet.steering.queued')}: ${text}`}>
            <div className={styles.dim} aria-hidden>❯</div>
            <div>{text} <span className={styles.dim}>· {t('fleet.steering.queued')}</span></div>
          </div>)}
        </div>}
        {notice && <div className={`${styles.ln} ${styles.dim} ${sharedStyles.cmdNote}`} role="status">{notice}</div>}
        {busy && <div className={`${styles.ln} ${styles.dim}`}>◆ {t('fleet.working')}</div>}
      </div>
    </ChatComposer>
  </div>;
}
