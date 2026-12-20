import historyText from './HistoryTypography.module.css';
import { useEffect, useRef, useState } from 'react';
import { RenameField, Button } from '@hub/shared';
import { HistoryItem, HistoryPanel } from './HistoryPanel';
import { ConfirmDialog } from './ConfirmDialog';
import { useChat } from './contexts/ChatContext';
import { CLAUDE_LABELS } from './chat/claude';
import { formatBrowserLocalDateTime } from './i18n/dateTime';
import { useLang, useT } from './i18n/i18n';

export function ChatHistoryPanel({ onLoad }: { onLoad: () => void }) {
  const t = useT();
  const { lang } = useLang();
  const {
    history, loadSession, deleteSession, renameSession,
    session,
  } = useChat();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);

  function handleLoad(id: string) {
    loadSession(id);
    onLoad();
  }

  return (
    <>
    <HistoryPanel
      count={history.length}
      emptyText={t('chatHistory.empty')}
    >
      {history.map((e) => {
        const displayTurns = [...e.turns, ...(e.failedAttempts?.flatMap(attempt => attempt.turns) ?? [])];
        const userTurns = displayTurns.filter((tr) => tr.role === 'user').length;
        const assistantTurns = displayTurns.filter((tr) => tr.role === 'assistant').length;
        const isCurrent = e.id === session.id;
        return (
          <HistoryItem
            key={e.id}
            body={
              <>
                {editingId === e.id ? (
                  <RenameInput
                    initial={e.title}
                    onCommit={(v) => { renameSession(e.id, v); setEditingId(null); }}
                    onCancel={() => setEditingId(null)}
                  />
                ) : (
                  <div
                    className={`${historyText.title} ${historyText.editable}`}
                    data-tooltip={`${e.title} - ${t('chatHistory.titleClickToRename')}`}
                    onClick={() => setEditingId(e.id)}
                  >
                    {isCurrent ? '* ' : ''}{e.title}
                  </div>
                )}
                <div className={historyText.meta}>
                  <time dateTime={new Date(e.updatedAt).toISOString()}>
                    {/* 24h clock: data views must not show AM/PM locale strings (DESIGN.md, times rule) */}
                    {formatBrowserLocalDateTime(e.updatedAt, lang, { hour12: false })}
                  </time>{' · '}{CLAUDE_LABELS[e.model] ?? e.model}
                  {' · '}{userTurns} / {assistantTurns}
                </div>
              </>
            }
            actions={
              <>
                <Button variant="outline" size="sm" onClick={() => handleLoad(e.id)}>
                  {t('common.resume')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setEditingId(e.id)}>{t('common.rename')}</Button>
                <Button variant="danger" size="sm" onClick={() => setDeleteId(e.id)}>{t('common.delete')}</Button>
              </>
            }
          />
        );
      })}
    </HistoryPanel>
    <ConfirmDialog
      open={deleteId !== null}
      title={t('chatHistory.deleteTitle')}
      message={t('chatHistory.deleteMessage')}
      confirmLabel={t('common.delete')}
      onConfirm={() => { if (deleteId) deleteSession(deleteId); setDeleteId(null); }}
      onCancel={() => setDeleteId(null)}
    />
    </>
  );
}

function RenameInput({
  initial, onCommit, onCancel,
}: {
  initial: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  function commit() {
    const trimmed = val.trim();
    if (!trimmed) onCancel();
    else if (trimmed === initial) onCancel();
    else onCommit(trimmed);
  }

  return (
    <RenameField
      inputRef={inputRef}
      type="text"
      value={val}
      onChange={(e) => setVal(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
    />
  );
}
