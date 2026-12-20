import { useState } from 'react';
import { Button } from '@hub/shared';
import { saveToken } from './api';
import { useT } from './i18n/i18n';
import styles from './LoginPage.module.css';

export function LoginPage({
  onSubmit,
  initialError,
}: {
  onSubmit: (token: string) => void;
  initialError?: string | null;
}) {
  const t = useT();
  const [value, setValue] = useState('');
  const [err, setErr] = useState<string | null>(initialError ?? null);

  function handle(e: React.FormEvent) {
    e.preventDefault();
    const v = value.trim();
    if (!v) {
      setErr(t('login.error.required'));
      return;
    }
    saveToken(v);
    onSubmit(v);
  }

  return (
    <div className={styles.page}>
      <form className={styles.card} onSubmit={handle}>
        <h1>{t('login.title')}</h1>
        <p>
          {t('login.intro.before')} <code>?key=...</code> {t('login.intro.after')}
        </p>
        <label>
          {t('login.field.apiKey')}
          <input
            type="password"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setErr(null);
            }}
            placeholder="cpx_..."
            autoFocus
          />
        </label>
        {err && <div className={`error-box ${styles.error}`}>{err}</div>}
        <Button type="submit" variant="primary">{t('common.signIn')}</Button>
      </form>
    </div>
  );
}
