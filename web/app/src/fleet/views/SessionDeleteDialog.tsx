import { useT } from '../../i18n/i18n';
import { useEffect, useRef, useState } from 'react';
import { Typography } from '@mui/material';
import { DoubleConfirmDialog } from '@hub/shared';
import type { AgentState } from '../../harness/api';

type DeleteDialogProps = { session: AgentState; anchor: HTMLButtonElement; remove: (id: string) => Promise<void>; close: () => void; returnFocus: React.RefObject<HTMLDivElement | null> };

export default function SessionDeleteDialog({ session, anchor, remove, close, returnFocus }: DeleteDialogProps) {
  const t = useT();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => () => { if (!anchor.isConnected) returnFocus.current?.focus(); }, [anchor, returnFocus]);
  const cancel = () => { if (!pending.current) close(); };
  const confirm = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { await remove(session.id); close(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { pending.current = false; setBusy(false); }
  };
  return <DoubleConfirmDialog anchor={anchor} title={t('fleet.delete_session_title', { name: session.title || t('fleet.new_session') })}
    confirmLabel={busy ? t('fleet.deleting') : t('fleet.delete')} busy={busy} destructive
    onClose={cancel} onConfirm={() => void confirm()}>
    <Typography variant="body2">{t('fleet.this_cannot_be_undone')}</Typography>
    {error && <Typography role="alert" variant="body2" color="error">{error}</Typography>}
  </DoubleConfirmDialog>;
}
