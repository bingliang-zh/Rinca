import { useEffect, useState } from 'react';
import { clearToken, loadToken, probeToken } from './api';
import { clearConfigCache } from './config';
import sharedStyles from '@hub/shared/styles.module.css';
import appStyles from './index.module.css';
import { LoginPage } from './LoginPage';
import { App } from './App';
import { LangProvider } from './i18n/i18n';
import { useT } from './i18n/i18n';
import loginStyles from './LoginPage.module.css';
export function Root() {
  const [token, setToken] = useState<string | null>(() => loadToken());
  const [trustedLanMode, setTrustedLanMode] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch('/health', { cache: 'no-store' })
      .then((response) => response.ok ? response.json() as Promise<{ accessMode?: string }> : null)
      .then((runtime) => {
        if (!cancelled) {
          const trustedLan = runtime?.accessMode === 'trusted-lan';
          if (trustedLan) clearToken();
          setTrustedLanMode(trustedLan);
        }
      })
      .catch(() => {
        // A health probe failure must fail closed into the normal key flow.
        if (!cancelled) setTrustedLanMode(false);
      });
    return () => { cancelled = true; };
  }, []);

  // Re-run loadToken if window regains focus (handles ?key= bootstrap edge cases)
  useEffect(() => {
    if (!token) {
      const t = loadToken();
      if (t) setToken(t);
    }
  }, [token]);

  function logout() {
    clearConfigCache();
    clearToken();
    setToken(null);
  }

  return (
    <div className={`${sharedStyles.root} ${appStyles.root}`}>
      <LangProvider>
        <RootContent
          trustedLanMode={trustedLanMode}
          token={token}
          logout={logout}
          setToken={setToken}
        />
      </LangProvider>
    </div>
  );
}

function RootContent({
  trustedLanMode,
  token,
  logout,
  setToken,
}: {
  trustedLanMode: boolean | null;
  token: string | null;
  logout: () => void;
  setToken: (value: string) => void;
}) {
  const t = useT();
  const [authError, setAuthError] = useState<string | null>(null);

  // Detect a stored token the server no longer knows (401) instead of
  // letting the app silently render an empty model catalog: log out and
  // surface the reason on the login page.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void probeToken(token).then((result) => {
      if (cancelled) return;
      if (result === 'invalid') {
        logout();
        setAuthError(t('login.error.invalid'));
      } else {
        setAuthError(null);
      }
    });
    return () => { cancelled = true; };
  }, [token]);

  if (trustedLanMode === null) {
    return <div className={loginStyles.page}><div className={loginStyles.card}><p>{t('common.loading')}</p></div></div>;
  }
  if (trustedLanMode) return <App token="" onLogout={logout} trustedLan />;
  if (!token) return <LoginPage onSubmit={(value) => { setAuthError(null); setToken(value); }} initialError={authError} />;
  return <App token={token} onLogout={logout} />;
}
