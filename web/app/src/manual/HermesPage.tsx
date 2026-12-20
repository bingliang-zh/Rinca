import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { useT } from '../i18n/i18n';
import { CopyBlock } from './Code';

function pageOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export function HermesPage() {
  const t = useT();
  const base = `${pageOrigin()}/api/v1`;

  const envFile = `AI_PROXY_HUB_API_KEY=cpx_REPLACE_WITH_YOUR_KEY

# ai-proxy-hub keeps the upstream Responses stream behavior intact; it does
# not inject synthetic progress events. Give Hermes more time before it
# reconnects, especially for large-context requests.
HERMES_CODEX_TTFB_TIMEOUT_SECONDS=45
HERMES_CODEX_TTFB_MAX_SECONDS=60`;

  const configFile = `model:
  default: gpt-5.6-luna
  provider: ai-proxy-hub
  base_url: ${base}
  api_mode: codex_responses
  context_length: 272000
  supports_vision: false

providers:
  ai-proxy-hub:
    name: ai-proxy-hub
    base_url: ${base}
    key_env: AI_PROXY_HUB_API_KEY
    default_model: gpt-5.6-luna
    api_mode: codex_responses
    discover_models: true

agent:
  reasoning_effort: xhigh`;

  const commandsFile = `# Use the built-in default profile (~/.hermes)
hermes profile use default

# Persist the default model/provider
hermes config set model.default gpt-5.6-luna
hermes config set model.provider ai-proxy-hub
hermes config set agent.reasoning_effort xhigh

# One-shot model switch (does not change the default)
hermes -m gpt-5.6-sol --provider ai-proxy-hub`;

  return (
    <PageBody isDocument={true} className={`${styles['manual-page']} hermes-manual-page`}>
      <p className={styles['manual-intro']}>{t('manual.hermes.intro')}</p>

      <section>
        <h3>{t('manual.hermes.section.setup')}</h3>
        <p>{t('manual.hermes.setup.body')}</p>
        <CopyBlock code={commandsFile} />
      </section>

      <section>
        <h3>{t('manual.hermes.section.env')}</h3>
        <p>{t('manual.hermes.env.body')}</p>
        <CopyBlock code={envFile} />
      </section>

      <section>
        <h3>{t('manual.hermes.section.config')}</h3>
        <p>{t('manual.hermes.config.body')}</p>
        <CopyBlock code={configFile} />
      </section>

      <section>
        <h3>{t('manual.hermes.section.notes')}</h3>
        <p>{t('manual.hermes.notes.body')}</p>
      </section>
    </PageBody>
  );
}
