import historyText from './HistoryTypography.module.css';
import { useEffect, useState } from 'react';
import { Button } from '@hub/shared';
import { ConfirmDialog } from './ConfirmDialog';
import { HistoryItem, HistoryPanel } from './HistoryPanel';
import {
  deleteTtsHistoryEntry,
  getTtsHistoryAudio,
  listTtsHistory,
  type TtsHistoryEntry,
} from './ttsHistory';
import { formatBrowserLocalDateTime } from './i18n/dateTime';
import { useLang, useT } from './i18n/i18n';

const FOUNDRY_ENGINE = 'foundry';
const BREEZE_ENGINE = 'breeze';

export function TtsHistoryPanel({
  token,
  reloadKey,
  onResume,
}: {
  token: string;
  reloadKey: number;
  onResume: (entry: TtsHistoryEntry) => void;
}) {
  const t = useT();
  const { lang } = useLang();
  const [entries, setEntries] = useState<TtsHistoryEntry[]>([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TtsHistoryEntry | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    let active = true;
    setEntries([]);
    setError('');
    setDeleteTarget(null);
    void listTtsHistory(token, (cached) => { if (active) setEntries(cached); })
      .then((next) => { if (active) setEntries(next); })
      .catch(() => { if (active) setError(t('tts.history.loadError')); });
    return () => { active = false; };
  }, [reloadKey, token]);

  async function download(entry: TtsHistoryEntry) {
    setBusyId(entry.id);
    setError('');
    try {
      const blob = await getTtsHistoryAudio(token, entry.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `speech-${entry.id.slice(0, 8)}.${entry.outputFormat}`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setError(t('tts.history.playError'));
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (!target) return;
    setConfirmBusy(true);
    try {
      await deleteTtsHistoryEntry(token, target.id);
      setEntries((current) => current.filter((entry) => entry.id !== target.id));
      setDeleteTarget(null);
      setError('');
    } catch {
      setError(t('tts.history.loadError'));
    } finally {
      setConfirmBusy(false);
    }
  }

  return (
    <>
      {error && <div className="history-error" role="alert">{error}</div>}
      <HistoryPanel
        count={entries.length}
        emptyText={t('tts.history.empty')}
      >
        {entries.map((entry) => {
          const engineName = entry.engine === FOUNDRY_ENGINE ? entry.model : entry.engine === BREEZE_ENGINE ? t('tts.engine.breeze') : t('tts.engine.azureSpeech');
          return (
            <HistoryItem
              key={entry.id}
              body={(
                <>
                  <div className={historyText.title} data-tooltip={entry.input}>{entry.input}</div>
                  <div className={historyText.meta}>
                    <time dateTime={new Date(entry.createdAt).toISOString()}>
                      {formatBrowserLocalDateTime(entry.createdAt, lang, { hour12: false })}
                    </time>
                    {' · '}{engineName}
                    {' · '}{entry.voice}{' · '}{entry.outputFormat}
                    {' · '}{(entry.audioBytes / 1024 / 1024).toFixed(1)} MB
                  </div>
                </>
              )}
              actions={(
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => onResume(entry)}
                  >
                    {t('common.resume')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busyId !== null}
                    onClick={() => void download(entry)}
                  >
                    {t('common.download')}
                  </Button>
                  <Button variant="danger" size="sm" onClick={() => setDeleteTarget(entry)}>
                    {t('common.delete')}
                  </Button>
                </>
              )}
            />
          );
        })}
      </HistoryPanel>

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('tts.history.deleteTitle')}
        message={t('tts.history.deleteMessage')}
        confirmLabel={t('common.delete')}
        busy={confirmBusy}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
}
