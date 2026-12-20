import { Box, Button, Popover, Typography } from '@mui/material';
import type { ReactNode } from 'react';
import styles from './DoubleConfirmDialog.module.css';

/** An anchored second step for an action, dismissed by Escape or clicking outside. */
export function DoubleConfirmDialog({ anchor, title, children, confirmLabel, onConfirm, onClose, busy = false, disabled = false, destructive = false }: {
  anchor: HTMLElement | null;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  busy?: boolean;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return <Popover open={Boolean(anchor)} anchorEl={anchor} onClose={() => { if (!busy) onClose(); }}
    anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
    transformOrigin={{ vertical: 'top', horizontal: 'right' }}
    slotProps={{ paper: { role: 'dialog', 'aria-label': title, className: styles.paper } }}>
    <Box className={styles.content}>
      <Typography variant="subtitle2">{title}</Typography>
      {children}
      <Box className={styles.actions}>
        <Button size="small" variant="contained" color={destructive ? 'error' : 'primary'} disabled={busy || disabled} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </Box>
    </Box>
  </Popover>;
}
