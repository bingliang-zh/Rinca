import { useState } from 'react';
import { Button } from '@hub/shared';
import { useT } from '../i18n/i18n';
import type { AgentApi, AgentArtifact } from './api';
import { AgentPreview } from './AgentPreview';

function size(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
export function AgentArtifacts({ artifacts, api, changed }: { artifacts: AgentArtifact[]; api: AgentApi; changed?: number }) {
  const t = useT();
  const safe = [...new Map(artifacts.filter(item => item.version === 1 && item.type === 'download'
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.id)).map(item => [item.id, item])).values()];
  if (!safe.length) return null;
  return <section className="agent-artifacts" aria-label={t('agent.artifact.results')}>
    <h2>{t('agent.artifact.results')}</h2>
    {safe.map(artifact => <ArtifactRow key={artifact.id} artifact={artifact} api={api} changed={changed} />)}
  </section>;
}
function ArtifactRow({ artifact, api, changed }: { artifact: AgentArtifact; api: AgentApi; changed?: number }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(false);
  const availablePreview = artifact.available && artifact.preview && artifact.preview.expiresAt > Date.now();
  async function download() {
    setBusy(true); setError('');
    let url: string | undefined;
    try {
      // Derive the route from the validated ID, never from model-supplied URLs.
      const blob = await api.blob(`/artifacts/${artifact.id}/download`);
      url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = artifact.filename;
      document.body.append(link); link.click(); link.remove();
    } catch (error) { setError((error as Error).message); }
    finally { if (url) setTimeout(() => URL.revokeObjectURL(url!), 1000); setBusy(false); }
  }
  return <article className="agent-artifact">
    <div className="agent-artifact-row">
      <div className="agent-artifact-name"><strong>{artifact.title}</strong>
        <span>{artifact.filename} · {size(artifact.bytes)} · {t(artifact.format === 'zip' ? 'agent.artifact.archive' : 'agent.artifact.file')}</span>
      </div>
      <div className="agent-actions">
        <Button type="button" variant="outline" size="sm" disabled={busy || !artifact.available} onClick={() => void download()}>
          {t(artifact.format === 'zip' ? 'agent.artifact.downloadZip' : 'common.download')}
        </Button>
        {artifact.preview && <>
          <Button type="button" variant="outline" size="sm" disabled={!availablePreview} aria-expanded={preview} onClick={() => setPreview(open => !open)}>
            {t('agent.artifact.preview')}
          </Button>
          {availablePreview && <Button type="button" variant="outline" size="sm"
            onClick={() => window.open(`/app/agent/preview/${artifact.id}`, '_blank', 'noopener,noreferrer')}>
            {t('agent.artifact.openPreview')}
          </Button>}
        </>}
      </div>
    </div>
    {!artifact.available && <p className="chat-failure" role="alert">{t('agent.artifact.unavailable')}</p>}
    {artifact.preview && !availablePreview && artifact.available
      && <p className="agent-state-note">{t('agent.artifact.previewExpired')}</p>}
    {error && <p className="chat-failure" role="alert">{error}</p>}
    {preview && availablePreview && <AgentPreview id={artifact.id} api={api} changed={changed} onClose={() => setPreview(false)} />}
  </article>;
}
