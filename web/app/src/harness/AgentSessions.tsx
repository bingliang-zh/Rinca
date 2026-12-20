import historyText from '../HistoryTypography.module.css';
import styles from './agent.module.css';
import { useState } from 'react';
import { Button } from '@hub/shared';
import { HistoryItem, HistoryPanel } from '../HistoryPanel';
import { ConfirmDialog } from '../ConfirmDialog';
import { useLang, useT } from '../i18n/i18n';
import { formatBrowserLocalDateTime } from '../i18n/dateTime';
import type { AgentState } from './api';
import { AgentToggle } from './AgentToggle';
import { sessionDisplayTitle } from './presentation';

export function AgentSessions({ sessions, activeId, busy, onOpen, onAutoRename, onDelete }: {
  sessions: AgentState[]; activeId: string | null; busy: boolean;
  onOpen: (id: string) => void;
  onAutoRename: (id: string, enabled: boolean) => void; onDelete: (id: string) => void;
}) {
  const t = useT(); const { lang } = useLang();
  const [deleting, setDeleting] = useState<string>();
  return <>
    <HistoryPanel count={sessions.length} emptyText={t('chatHistory.empty')} className={styles.sessionsPanel}>
      {sessions.map(session => <HistoryItem key={session.id} body={<>
        <div className={historyText.title} data-tooltip={sessionDisplayTitle(session, t('chat.button.newChat'))}>
          {session.id === activeId ? '* ' : ''}{sessionDisplayTitle(session, t('chat.button.newChat'))}</div>
        <div className={historyText.meta}>
          <time dateTime={new Date(session.updatedAt).toISOString()}>{formatBrowserLocalDateTime(session.updatedAt, lang, { hour12: false })}</time>
          {' · '}{t(`agent.status.${session.status}`)}{' · '}{session.selection?.modelKey}
          {session.goal && <div>{session.goal.objective}</div>}
        </div>
      </>} actions={<>
        <Button variant="outline" size="sm" onClick={() => onOpen(session.id)}>{t('common.resume')}</Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={() => setDeleting(session.id)}>{t('common.delete')}</Button>
        <div className="agent-auto-rename"><span>{t('agent.autoRename')}</span><AgentToggle label={t('agent.autoRename')}
          checked={session.autoRename.enabled} disabled={busy} onToggle={enabled => onAutoRename(session.id, enabled)} /></div>
      </>} />)}
    </HistoryPanel>
    <ConfirmDialog open={!!deleting} title={t('chatHistory.deleteTitle')} message={t('agent.deleteMessage')}
      confirmLabel={t('common.delete')} busy={busy} onCancel={() => setDeleting(undefined)}
      onConfirm={() => { if (deleting) onDelete(deleting); setDeleting(undefined); }} />
  </>;
}
