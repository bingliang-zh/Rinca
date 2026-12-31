import { useState, type ReactNode } from 'react';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import InputBase, { type InputBaseProps } from '@mui/material/InputBase';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import styles from './SecretInput.module.css';

export interface SecretInputProps extends Omit<InputBaseProps, 'type' | 'endAdornment'> {
  /** Accessible name for the input; the reveal toggle derives its own label. */
  label: string;
  toggleLabels?: { show: string; hide: string };
  /** Optional trailing hint rendered under the field (e.g. a Link). */
  trailing?: ReactNode;
}

/** Standard secret field built on MUI InputBase: the value stays password
 *  dots by default and the eye lives in the input's endAdornment, bright
 *  when revealed and dim while hidden. */
export function SecretInput({ label, toggleLabels, trailing, className, inputProps, autoComplete = 'new-password', ...input }: SecretInputProps) {
  const [revealed, setRevealed] = useState(false);
  return <div className={styles.field}>
    <InputBase
      {...input}
      className={[styles.input, className].filter(Boolean).join(' ')}
      inputProps={{ ...inputProps, 'aria-label': label, autoComplete }}
      type={revealed ? 'text' : 'password'}
      endAdornment={<InputAdornment position="end">
        <IconButton
          className={styles.reveal}
          size="small"
          aria-pressed={revealed}
          type="button"
          aria-label={revealed ? toggleLabels?.hide ?? `Hide ${label}` : toggleLabels?.show ?? `Show ${label}`}
          title={revealed ? toggleLabels?.hide ?? 'Hide value' : toggleLabels?.show ?? 'Show value'}
          onClick={() => setRevealed((current) => !current)}
          onMouseDown={(event) => event.preventDefault()}
        >
          {revealed ? <VisibilityIcon fontSize="small" /> : <VisibilityOffIcon fontSize="small" />}
        </IconButton>
      </InputAdornment>}
    />
    {trailing}
  </div>;
}
