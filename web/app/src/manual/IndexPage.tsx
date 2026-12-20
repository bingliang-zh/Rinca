import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { Link } from 'react-router-dom';
import { useT } from '../i18n/i18n';

interface SurfaceRow {
  id: string;
  labelKey: string;
  path: string;
  protocol: string;
  officialUrl: string;
}

const SURFACES: SurfaceRow[] = [
  { id: 'anthropic', labelKey: 'manual.surfaces.anthropic', path: '/api/v1/messages', protocol: 'Anthropic Messages', officialUrl: 'https://docs.anthropic.com/en/api/messages' },
  { id: 'chat', labelKey: 'manual.surfaces.chat', path: '/api/v1/chat/completions', protocol: 'OpenAI Chat Completions', officialUrl: 'https://platform.openai.com/docs/api-reference/chat' },
  { id: 'responses', labelKey: 'manual.surfaces.responses', path: '/api/v1/responses', protocol: 'OpenAI Responses', officialUrl: 'https://platform.openai.com/docs/api-reference/responses' },
  { id: 'images', labelKey: 'manual.surfaces.images', path: '/api/image/gen', protocol: 'Azure Foundry GPT-Image', officialUrl: 'https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/dall-e?tabs=dalle-3' },
];

export function IndexPage() {
  const t = useT();

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <PageBody isDocument={true} className={styles['manual-page']}>
      <p className={styles['manual-intro']}>{t('manual.intro')}</p>

      <section>
        <h3>{t('manual.section.surfaces')}</h3>
        <table className={styles['manual-table']}>
          <thead>
            <tr>
              <th>{t('manual.surfaces.col.surface')}</th>
              <th>{t('manual.surfaces.col.url')}</th>
              <th>{t('manual.surfaces.col.protocol')}</th>
            </tr>
          </thead>
          <tbody>
            {SURFACES.map((s) => (
              <tr key={s.id}>
                <td>{t(s.labelKey)}</td>
                <td><code>{origin}{s.path}</code></td>
                <td>
                  {s.protocol}{' '}
                  <a
                    className={styles['manual-inline-link']}
                    href={s.officialUrl}
                    target="_blank"
                    rel="noreferrer"
                    data-tooltip={t('manual.surfaces.official')}
                  >
                    {t('manual.surfaces.official')}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section><Link to="/manual/comfyui-cli">{t('nav.manual.comfyui')}</Link></section>
      <section>
        <h3>{t('manual.section.auth')}</h3>
        <p>{t('manual.auth.body')}</p>
      </section>
    </PageBody>
  );
}
