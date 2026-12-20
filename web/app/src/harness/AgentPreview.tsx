import { useEffect, useState } from 'react';
import { Button } from '@hub/shared';
import { useT } from '../i18n/i18n';
import type { AgentApi } from './api';
import { previewBundle } from './previewBundle';

/**
 * Renders a published website bundle. The caller decides when the publication
 * may have changed: `changed` is the session's change counter, so an inline
 * preview reloads when the runtime reports a new revision and the standalone
 * new-tab view (which has no session to follow) loads once and reloads only on
 * manual refresh. Nothing here polls on a timer.
 */
export function AgentPreview({ id, api, changed, onClose, showToolbar = true }: {
  id: string; api: AgentApi; changed?: number; onClose?: () => void; showToolbar?: boolean;
}) {
  const t = useT();
  const [src, setSrc] = useState('');
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let revision: string | undefined;
    setSrc(''); setLoaded(false); setError(false);
    async function load() {
      try {
        const artifact = await api.artifact(id, controller.signal);
        if (cancelled) return;
        if (!artifact.available || !artifact.preview || artifact.preview.expiresAt <= Date.now()) throw new Error('Unavailable preview');
        // Unchanged metadata never redownloads the bundle.
        if (revision !== artifact.preview.revision) {
          const bundle = await api.blob(`/artifacts/${encodeURIComponent(id)}/download`, controller.signal);
          const document = await previewBundle(bundle, artifact.preview.entry);
          if (cancelled) return;
          revision = artifact.preview.revision;
          setSrc(document);
        }
        setError(false);
      } catch {
        if (!cancelled) { setSrc(''); setError(true); revision = undefined; }
      }
    }
    void load();
    return () => { cancelled = true; controller.abort(); };
  }, [api, changed, id, refresh]);
  useEffect(() => { setLoaded(false); }, [src]);
  return <section className="agent-preview" aria-label={t('agent.artifact.preview')}>
    {showToolbar && <div className="agent-preview-toolbar">
      <span className="agent-state-note">{t('agent.artifact.privateLive')}</span>
      <div className="agent-actions">
        <Button type="button" variant="outline" size="sm" onClick={() => setRefresh(value => value + 1)}>
          {t('agent.artifact.refresh')}
        </Button>
        {onClose && <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t('agent.artifact.closePreview')}
        </Button>}
      </div>
    </div>}
    {error ? <p className="chat-failure" role="alert">{t('agent.artifact.previewUnavailable')}</p>
      : !loaded && <span className="agent-state-note" role="status">{t('common.loading')}</span>}
    {src && <iframe key={refresh} className="agent-preview-frame" srcDoc={src} title={t('agent.artifact.previewTitle')}
      sandbox="allow-scripts" referrerPolicy="no-referrer" allow="clipboard-read 'none'; clipboard-write 'none'; camera 'none'; microphone 'none'; geolocation 'none'"
      onLoad={() => setLoaded(true)} />}
  </section>;
}
