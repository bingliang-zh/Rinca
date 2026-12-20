import { forwardRef } from 'react';
import type { CSSObject } from '@mui/material/styles';
import ButtonBase from '@mui/material/ButtonBase';
import InputBase, { type InputBaseProps } from '@mui/material/InputBase';
import styles from './SquareControls.module.css';
import type { ButtonBaseProps } from '@mui/material/ButtonBase';
import Select from '@mui/material/Select';

/** Small round remove affordance on chat attachment thumbnails. */
export const AttachmentRemove = forwardRef<HTMLButtonElement, ButtonBaseProps>(function AttachmentRemove({ className, ...props }, ref) {
  return <ButtonBase {...props} ref={ref} className={[styles.attachmentRemove, className].filter(Boolean).join(' ')} />;
});

/* Shared box for the square mono text controls (Select / InputBase /
   composer) so surface + focus styling lives in one place. Padding and
   height are declared per control because their geometry differs
   (arrow slot, multiline). */
export const squareTextSurface: CSSObject = {
  background: 'var(--bg)',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: 0,
  '&.Mui-focused': { borderColor: 'var(--border-hi)', boxShadow: 'none' },
};

/* Shared square mono Select. Height/font match Button md; the popup
   paper reuses the shared menu surface. The wrapper keeps a plain string API for callers. */

export interface SquareSelectProps {
  /** id of the caption this control is labelled by (chat pattern). */
  labelId?: string;
  value: string;
  disabled?: boolean;
  className?: string;
  children?: React.ReactNode;
  onChange: (next: string) => void;
}

export function SquareSelect({ labelId, value, disabled, className, children, onChange }: SquareSelectProps) {
  return (
    <Select
      {...(labelId ? { labelId } : {})}
      className={[styles.select, className].filter(Boolean).join(' ')}
      value={value}
      disabled={disabled}
      MenuProps={{ slotProps: { paper: { className: 'square-menu-paper' } } }}
      onChange={(e) => onChange(e.target.value as string)}
    >
      {children}
    </Select>
  );
}

/* Shared square mono single-line field (text / number inputs). The root
   inset is the single padding source; the inner input carries padding: 0. */
export const SquareTextField = forwardRef<HTMLDivElement, InputBaseProps>(function SquareTextField({ className, ...props }, ref) {
  return <InputBase {...props} ref={ref} className={[styles.textField, className].filter(Boolean).join(' ')} />;
});

/* Shared square mono multiline field (prompt composers, form textarea). */
export const SquareTextArea = forwardRef<HTMLDivElement, InputBaseProps>(function SquareTextArea({ className, ...props }, ref) {
  return <InputBase {...props} ref={ref} className={[styles.textArea, className].filter(Boolean).join(' ')} />;
});

/* Chat message composer: match the rendered message typography. */
export const ChatTextArea = forwardRef<HTMLDivElement, InputBaseProps>(function ChatTextArea({ className, ...props }, ref) {
  return <InputBase {...props} ref={ref} className={[styles.chatArea, className].filter(Boolean).join(' ')} />;
});

/* Inline session rename field (chat history). */
export const RenameField = forwardRef<HTMLDivElement, InputBaseProps>(function RenameField({ className, ...props }, ref) {
  return <InputBase {...props} ref={ref} className={[styles.rename, className].filter(Boolean).join(' ')} />;
});
