import { useT } from '../../i18n/i18n';
import { useCallback, useMemo, type CSSProperties, type ReactNode } from 'react';
import chatStyles from '../../Chat.module.css';
import styles from '../styles/chatRich.module.css';
import sharedStyles from '../styles/shared.module.css';
import { useTranscriptScroll } from './useTranscriptScroll';
import type { AgentCommand, AgentDetail, AgentMessage } from '../../harness/api';
import { AgentTranscript } from '../../harness/AgentTranscript';
import { agentApi } from '../../harness/api';
import { authToken, runtimeId, runtimeRequestId } from '../api';
import ChatComposer from './ChatComposer';
import useCoarsePointer from '../useCoarsePointer';
import ChatStatusBar from './ChatStatusBar';
import PiStartup from './PiStartup';
import { queuedMessages } from './queued';
import type { DraftStore } from './draftStore';

/* The rich renderer is the Agent page's transcript, so a pane shows tool runs,
   attachments and the streaming reply exactly where the full page does. Only
   the composer is the pane's own. */
export type ChatRendererProps = {
  session: string | null;
  runtime?: string | null;
  draft: DraftStore;
  send: (text: string) => void;
  disabled?: boolean;
  waiting?: boolean;
  busy: boolean;
  error: string;
  notice: string;
  messages: AgentMessage[];
  /** Messages typed into the running Pi but not yet delivered. */
  queued?: { steering: string[]; followUp: string[] };
  commands: AgentCommand[];
  hasOlder: boolean;
  loadOlder: () => void;
  pi?: AgentDetail['pi'];
  status?: AgentDetail['status'];
  context?: AgentDetail['context'];
  selection?: { modelKey?: string; thinkingLevel?: string };
  streaming?: boolean;
  /** Reconnecting notice drawn over the transcript only, never the composer. */
  overlay?: ReactNode;
  /** Session stream down: typing stays, sending waits for the reconnect. */
  sendBlocked?: boolean;
  blockedLabel?: string;
};

/* Module-level so the memoized transcript keeps its identity across pane
   re-renders; a new function prop every time would re-render every message. */
const renderReplyMetadata = ({ model, thinkingLevel, e2eMs }: AgentMessage) => {
  const duration = e2eMs === undefined ? '' : `${(e2eMs / 1000).toFixed(1)}s`;
  const selection = `${model ?? ''}${thinkingLevel ? `:${thinkingLevel}` : ''}`;
  const label = [selection, duration].filter(Boolean).join(' ');
  return label ? <div className={styles.replyMetadata}>{label}</div> : null;
};

export default function ChatRichView({ session, draft, send, busy, disabled, waiting, error, notice, messages, queued, commands, runtime, hasOlder, loadOlder, pi, status, context, selection, streaming, actions, interrupt, overlay, sendBlocked, blockedLabel }: ChatRendererProps & { actions?: ReactNode; interrupt?: () => void }) {
  const t = useT(), coarse = useCoarsePointer();
  const token = authToken(), device = runtimeRequestId(runtime || runtimeId() || 'legacy-default');
  const api = useMemo(() => agentApi(token, device), [token, device]);
  const loadImage = useMemo(() => session ? (id: string, signal: AbortSignal) => api.sessionImage(session, id, signal) : undefined, [api, session]);
  const loadAttachment = useCallback((id: string) => api.blob(`/attachments/${id}`), [api]);
  const download = useCallback((path: string) => void api.blob(path).then(blob => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = path.split('/').pop() ?? 'file'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }), [api]);
  const scroll = useTranscriptScroll(session, messages, loadOlder, hasOlder);
  const pending = queuedMessages(queued);

  return (
    <div data-chat-rich className={styles.cr}>
      <ChatComposer {...{ draft, send, busy, disabled, waiting, commands, actions, interrupt, sendBlocked, blockedLabel,
        statusBar: <ChatStatusBar busy={busy || streaming} status={status} selection={selection} context={context} pi={pi} /> }}>
        <div data-chat-log className={`${styles.log} ${chatStyles.root}`} {...scroll}>
          {error && <div className={sharedStyles.staticNotice} role="alert">{error}</div>}
          <PiStartup pi={pi} />
          {!messages.length && !error && <div className={sharedStyles.empty}>
          {busy ? t('fleet.preparing_session')
            : t(coarse ? 'fleet.nothing_here_yet_talk' : 'fleet.nothing_here_yet_ask_the_agent_something')}
          </div>}
          <AgentTranscript messages={messages} markdown activityPreview streaming={streaming} loadImage={loadImage}
            renderReplyMetadata={renderReplyMetadata}
            loadAttachment={loadAttachment}
            onDownload={download} />
          {pending.length > 0 && <div className={styles.queued} data-chat-queued role="list" aria-label={t('fleet.steering.section')}>
            {pending.map((text, index) => <article key={index} data-agent-message="user" data-chat-queued-message role="listitem" className="chat-bubble chat-user">
              <div data-agent-role className="chat-role"><span>{t('fleet.user')}</span></div>
              <div data-chat-content className="chat-content" style={{
                '--chat-message-bg': 'var(--chat-user-message-bg)',
                '--chat-message-fg': 'var(--chat-user-message-fg)',
                '--chat-message-border': 'var(--chat-user-message-border)',
              } as CSSProperties}>{text}</div>
              <span data-chat-queued-badge className={styles.queueStatus}>{t('fleet.steering.queued')}</span>
            </article>)}
          </div>}
          {notice && <div className={styles.cmdNote} role="status">{notice}</div>}
        </div>
        {overlay}
      </ChatComposer>
    </div>
  );
}
