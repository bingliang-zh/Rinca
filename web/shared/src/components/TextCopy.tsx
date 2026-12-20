import { useEffect, useRef, useState } from 'react';
import { Button } from './Button';
import styles from './TextCopy.module.css';

export interface TextCopyProps {
  text: string;
  labels: {
    field: string;
    copy: string;
    copyAction?: string;
    copied: string;
    failed: string;
  };
}

export function TextCopy(props: TextCopyProps) {
  return <TextCopyField key={props.text} {...props} />;
}

function TextCopyField({ text, labels }: TextCopyProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (feedback !== 'copied') return;
    const timer = setTimeout(() => setFeedback('idle'), 1500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('copied');
    } catch {
      field.current?.focus();
      field.current?.select();
      setFeedback('failed');
    }
  }

  return <div data-text-copy="">
    <div className={styles.field}>
      <textarea ref={field} className={styles.text} aria-label={labels.field}
        value={text} rows={2} readOnly spellCheck={false} onFocus={(event) => event.currentTarget.select()} />
      <Button size="xs" variant="outline" aria-label={labels.copyAction ?? labels.copy} disabled={!text} onClick={() => void copy()}>
        {feedback === 'copied' ? labels.copied : labels.copy}
      </Button>
    </div>
    <span role="status" className={feedback === 'failed' ? styles.failure : styles.screenReaderOnly}>
      {feedback === 'copied' ? labels.copied : feedback === 'failed' ? labels.failed : ''}
    </span>
  </div>;
}
