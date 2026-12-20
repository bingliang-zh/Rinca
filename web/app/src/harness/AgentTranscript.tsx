import { Fragment, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button } from '@hub/shared';
import { ChatMessageContent } from '../ChatMessageContent';
import { useT, useLang, type Lang } from '../i18n/i18n';
import { formatBrowserLocalDateTime, formatChatDayDate, formatChatMessageTime, isSameLocalDay } from '../i18n/dateTime';
import type { AgentAttachment, AgentMessage } from './api';
import PiImagePreview, { type LoadPiImage } from './PiImagePreview';

type Entry = { kind: 'reply'; message: AgentMessage } | { kind: 'activity'; id: string; messages: AgentMessage[] }
  | { kind: 'day'; id: number; timestamp: number };
interface Activity { id: string; name: string; result?: AgentMessage; path?: string }

/* Telegram/Discord-style transcript: the calendar day lives on a centered
   divider above each day's first message, so per-message clocks only need
   HH:mm for same-day traffic (full local date-time on hover). Messages
   without a timestamp (workers predating the field, live streaming lines)
   never start a day group. */
function withDayDividers(entries: Entry[]): Entry[] {
  const output: Entry[] = [];
  let day: number | undefined;
  for (const entry of entries) {
    const stamp = entry.kind === 'reply' ? entry.message.timestamp
      : entry.kind === 'activity' ? entry.messages.find(message => message.timestamp !== undefined)?.timestamp : undefined;
    if (stamp !== undefined && (day === undefined || !isSameLocalDay(stamp, day))) {
      output.push({ kind: 'day', id: output.length, timestamp: stamp });
      day = stamp;
    }
    output.push(entry);
  }
  return output;
}

function dayLabel(timestamp: number, lang: Lang, t: (key: string) => string): string {
  const now = Date.now();
  if (isSameLocalDay(timestamp, now)) return t('chat.date.today');
  if (isSameLocalDay(timestamp, now - 24 * 3600 * 1000)) return t('chat.date.yesterday');
  return formatChatDayDate(timestamp, lang);
}

function entries(messages: AgentMessage[], activityPreview: boolean): Entry[] {
  const output: Entry[] = [];
  for (const message of messages) {
    if (activityPreview && message.thinking) {
      const previous = output.at(-1);
      const thinking = { ...message, text: '', toolCalls: undefined, images: undefined };
      if (previous?.kind === 'activity') previous.messages.push(thinking);
      else output.push({ kind: 'activity', id: `thinking-${message.id}`, messages: [thinking] });
    }
    const tool = ['toolResult', 'compaction'].includes(message.role) || Boolean(message.toolCalls?.length);
    // Thinking-only turns and tool narration are not conversation replies.
    if (!tool && !message.text.trim() && !message.attachments?.length && !message.images?.length) continue;
    if (tool) {
      const previous = output.at(-1);
      const hasReply = activityPreview && message.role === 'assistant' && !!message.text.trim();
      const toolMessage = activityPreview ? { ...message, thinking: undefined, images: hasReply ? undefined : message.images } : message;
      // The activity group and a text reply split from the same message are
      // rendered as sibling entries; both would key on message.id and React
      // mis-reconciles duplicate keys, so a prepended older page duplicates
      // rendered bubbles. The activity group needs its own key space.
      if (previous?.kind === 'activity') previous.messages.push(toolMessage);
      else output.push({ kind: 'activity', id: `activity-${message.id}`, messages: [toolMessage] });
      if (hasReply) output.push({ kind: 'reply', message });
    } else output.push({ kind: 'reply', message });
  }
  return output;
}

/* Memoized: the transcript re-renders only when the message window or one of
   its callbacks actually changed. The pane re-renders on many unrelated state
   transitions (dialogs, pickers, send errors); redoing the entries() pass and
   re-parsing every message's markdown for those is what made typing in a long
   session lag. */
export const AgentTranscript = memo(function AgentTranscript({ messages, loadAttachment, onDownload, markdown, activityPreview = false, streaming = false, renderReplyMetadata, loadImage }: {
  messages: AgentMessage[]; loadAttachment: (id: string) => Promise<Blob>; loadImage?: LoadPiImage;
  renderReplyMetadata?: (message: AgentMessage) => ReactNode;
  onDownload: (path: string, name: string) => void; markdown: boolean; activityPreview?: boolean; streaming?: boolean;
}) {
  const t = useT(), { lang } = useLang();
  const transcript = useMemo(() => withDayDividers(entries(messages, activityPreview)), [messages, activityPreview]);
  return transcript.map((entry, index) => {
    if (entry.kind === 'day') return <div key={`day-${entry.id}`} data-chat-day className="chat-day-divider">
      <span>{dayLabel(entry.timestamp, lang, t)}</span>
    </div>;
    if (entry.kind === 'activity') {
      const operations = new Map<string, Activity>();
      for (const message of entry.messages) {
        for (const call of message.toolCalls ?? []) {
          const path = call.name === 'write' && typeof call.args.path === 'string' ? call.args.path : undefined;
          operations.set(call.id, { ...operations.get(call.id), id: call.id, name: call.name, path });
        }
        if (['toolResult', 'compaction'].includes(message.role)) {
          const id = message.toolCallId ?? message.id;
          const call = operations.get(id);
          operations.set(id, { ...call, id, name: call?.name ?? message.toolName
            ?? t(message.role === 'compaction' ? 'agent.compaction' : 'agent.toolResult'), result: message });
        }
      }
      const failed = [...operations.values()].filter(item => item.result?.isError).length;
      if (activityPreview) return <Fragment key={entry.id}>
        <ActivityPreview messages={entry.messages} operations={[...operations.values()]} active={streaming && index === transcript.length - 1} />
        {loadImage && entry.messages.flatMap(message => message.images ?? []).map(({ id }) => <PiImagePreview key={id} id={id} load={loadImage} />)}
      </Fragment>;
      return <details className="agent-activity" key={entry.id}>
        <summary>{t('agent.toolsSummary', { count: operations.size })}
          {failed > 0 && <span className="chat-attachment-error"> · {t('agent.toolsFailed', { count: failed })}</span>}
        </summary>
        {Array.from(operations.values(), item => <div className="agent-activity-item" key={item.id}>
          <div className="agent-activity-heading"><span>{item.name}{item.path && <code> · {item.path.split('/').at(-1)}</code>}</span>
            <span className={item.result?.isError ? 'chat-attachment-error' : ''}>
              {t(item.result ? (item.result.isError ? 'agent.status.failed' : 'agent.status.completed') : 'agent.status.running')}
            </span>
          </div>
          {item.result?.text && <pre>{item.result.text.length > 4000 ? `${item.result.text.slice(0, 4000)}\n…` : item.result.text}</pre>}
          {item.path && item.result && !item.result.isError && <Button variant="outline" size="sm"
            onClick={() => onDownload(`/files?path=${encodeURIComponent(item.path!)}`, item.path!.split('/').at(-1) || 'result')}>
            {t('common.download')}
          </Button>}
        </div>)}
      </details>;
    }
    const message = entry.message;
    const role = message.role === 'user' ? 'user' : 'assistant';
    const isStreamingMessage = message.id === 'streaming';
    return <article key={message.id} data-agent-message={role} data-chat-bubble className={`chat-bubble chat-${role}`}>
      <div data-agent-role className="chat-role"><span>{role}</span>
        {isStreamingMessage && <span data-agent-streaming className="chat-role-status">{t('chat.agent.thinking')}</span>}
      </div>
      {role === 'assistant' && !isStreamingMessage && renderReplyMetadata?.(message)}
      <div className="chat-body">
      {message.text && <div data-chat-content className={`chat-content${markdown ? ' chat-content-markdown' : ''}`} style={{
        '--chat-message-bg': `var(--chat-${role}-message-bg)`,
        '--chat-message-fg': `var(--chat-${role}-message-fg)`,
        '--chat-message-border': `var(--chat-${role}-message-border)`,
      } as CSSProperties}><ChatMessageContent content={message.text} markdown={markdown} /></div>}
      {!isStreamingMessage && message.timestamp !== undefined && (() => {
        const stamp = message.role === 'user' ? message.timestamp : message.endTime ?? message.timestamp;
        return <time data-chat-message-time dateTime={new Date(stamp).toISOString()}
          data-tooltip={formatBrowserLocalDateTime(stamp, lang)}>{formatChatMessageTime(stamp, lang)}</time>;
      })()}
      </div>
      {loadImage && message.images?.map(({ id }) => <PiImagePreview key={id} id={id} load={loadImage} />)}
      {message.attachments?.map(file => <SavedAttachment key={file.id} file={file} load={loadAttachment}
        onDownload={() => onDownload(`/attachments/${file.id}`, file.name)} />)}
    </article>;
  });
});

function ActivityPreview({ messages, operations, active }: { messages: AgentMessage[]; operations: Activity[]; active: boolean }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const thinking = messages.map(message => message.thinking).filter(Boolean).join('\n');
  const output = operations.map(item => item.result?.text || '').join('\n');
  useEffect(() => { if (active && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [active, thinking, output]);
  return <details className="fleet-chat-activity" data-chat-activity open={active || undefined}>
    <summary>{thinking ? t('agent.reasoningSummary') : t('agent.toolsSummary', { count: operations.length })}</summary>
    <div ref={ref} className="fleet-chat-activity-preview">
      {thinking && <div className="fleet-chat-activity-text">{thinking}</div>}
      {operations.map(item => <div key={item.id}>
        <div>{item.name} · {t(item.result && !item.result.partial ? (item.result.isError ? 'agent.status.failed' : 'agent.status.completed') : 'agent.status.running')}</div>
        {item.result?.text && <div className="fleet-chat-activity-text">{item.result.text}</div>}
      </div>)}
    </div>
  </details>;
}

function SavedAttachment({ file, load, onDownload }: { file: AgentAttachment; load: (id: string) => Promise<Blob>; onDownload: () => void }) {
  const [preview, setPreview] = useState<string>();
  const loadRef = useRef(load); loadRef.current = load;
  useEffect(() => {
    if (!file.mimeType.startsWith('image/')) return;
    let cancelled = false; let url: string | undefined;
    void loadRef.current(file.id).then(blob => {
      if (cancelled) return;
      url = URL.createObjectURL(blob); setPreview(url);
    }).catch(() => { /* Download remains available when preview decoding fails. */ });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [file.id, file.mimeType]);
  return <div>{preview && <img className="chat-message-image" src={preview} alt={file.name} />}
    <Button type="button" variant="outline" size="sm" onClick={onDownload}>{file.name}</Button></div>;
}
