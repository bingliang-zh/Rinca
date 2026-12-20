import { Modal, Button } from '@hub/shared';
import { useT } from './i18n/i18n';
import styles from './ConfirmDialog.module.css';

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <Modal open={open} onClose={onCancel} title={title}
      actions={<>
        <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={onConfirm}>{confirmLabel}</Button>
      </>}>
      <p className={styles.message}>{message}</p>
    </Modal>
  );
}
