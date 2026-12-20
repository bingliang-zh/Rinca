import styles from './SpeechPage.module.css';
import { SquareTextArea } from '@hub/shared';
import { useT } from './i18n/i18n';

interface InstructionField {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}

function CountedTextArea({
  label,
  placeholder,
  value,
  maxLength,
  required = false,
  onChange,
}: InstructionField & { maxLength: number; required?: boolean }) {
  const t = useT();
  return (
    <label className={styles['tts-input-field']}>
      <span className={styles['tts-input-header']}>
        <span>{label}</span>
        <small>{t('tts.field.input.count', { count: value.length, max: maxLength })}</small>
      </span>
      <SquareTextArea
        required={required}
        multiline
        value={value}
        onChange={(event) => onChange(event.target.value.slice(0, maxLength))}
        placeholder={placeholder}
        inputProps={{ maxLength, 'aria-label': label }}
      />
    </label>
  );
}

/** One input layout for all engines; only the native instruction binding varies. */
export function TtsTextInputs({
  text,
  maxTextLength,
  onTextChange,
  instruction,
}: {
  text: string;
  maxTextLength: number;
  onTextChange: (value: string) => void;
  instruction?: InstructionField;
}) {
  const t = useT();
  return (
    <div className={`${styles['tts-text-inputs']}${instruction ? ` ${styles['tts-text-inputs--with-instructions']}` : ''}`}>
      <CountedTextArea
        label={t('tts.field.input')}
        placeholder={t('tts.field.input.placeholder')}
        value={text}
        maxLength={maxTextLength}
        required
        onChange={onTextChange}
      />
      {instruction && <CountedTextArea {...instruction} maxLength={1500} />}
    </div>
  );
}
