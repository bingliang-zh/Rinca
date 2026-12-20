import { useT } from '../../i18n/i18n';
import type { AgentDetail, PiStatus } from '../../harness/api';
import styles from '../styles/chatStatus.module.css';

type Props = {
  busy?: boolean;
  status?: PiStatus;
  selection?: { modelKey?: string; thinkingLevel?: string };
  context?: AgentDetail['context'];
  pi?: AgentDetail['pi'];
};

const compact = (tokens: number) => tokens >= 1_000_000
  ? `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  : tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k` : String(tokens);

const duration = (ms: number) => {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  const digits = (value: number) => String(value).padStart(2, '0');
  return hours ? `${hours}:${digits(minutes % 60)}:${digits(seconds % 60)}` : `${minutes}:${digits(seconds % 60)}`;
};

/* Session status lives with the input, not inside the transcript. */
export default function ChatStatusBar({ busy = false, status, selection, context, pi }: Props) {
  const t = useT();
  const phase = status?.phase ?? (busy ? 'working' : 'idle');
  const active = phase !== 'idle';
  const note = status?.note;
  if (!active && !note && !selection?.modelKey && !context && !pi?.usage && !pi?.extensionStatuses?.length) return null;
  const phaseLabel = phase === 'tool' ? t('fleet.status_tool', { tool: status?.toolName || t('fleet.tool') })
    : phase === 'compacting' ? t('fleet.status_compacting')
    : phase === 'summarizing' ? t('fleet.status_summarizing')
    : phase === 'retrying' && status?.attempt && status.maxAttempts ? t('fleet.status_retrying', { attempt: status.attempt, max: status.maxAttempts })
    : t('fleet.working');
  const usage = pi?.usage && [pi.usage.input && `↑${compact(pi.usage.input)}`, pi.usage.output && `↓${compact(pi.usage.output)}`,
    pi.usage.cacheRead && `R${compact(pi.usage.cacheRead)}`]
    .filter(Boolean).join(' ');
  const contextLabel = context && (context.tokens === null ? 'ctx -' : `${(context.percent ?? 0).toFixed(1)}%/${compact(context.contextWindow)}`);
  const model = [selection?.modelKey, selection?.thinkingLevel].filter(Boolean).join(' / ');
  const details = [usage, contextLabel].filter(Boolean).join(' ');
  return <div data-chat-status role="status" className={styles.bar}>
    {active && <span className={styles.phase}>{phaseLabel}{status?.elapsedMs !== undefined ? ` ${duration(status.elapsedMs)}` : ''}</span>}
    <div className={styles.info}>
      <div className={styles.notes}>
        {note && <span className={styles.note} data-chat-status-note={status?.noteKind ?? 'info'}>{note}</span>}
        {pi?.extensionStatuses?.map(item => <span key={item.key} className={styles.note}>{item.text}</span>)}
      </div>
      {details && <span className={styles.usage}>{details}</span>}
    </div>
    {model && <span className={styles.model}>{model}</span>}
  </div>;
}
