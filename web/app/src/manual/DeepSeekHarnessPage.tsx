import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { useT } from '../i18n/i18n';
import { CopyBlock } from './Code';

export function DeepSeekHarnessPage() {
  const t = useT();
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const config = `# Merge into the existing llm-pi-ai config in $DSH_HOME/profiles/web/cordis.patch.yml.
# Preserve all other provider entries; do not replace the whole profile.
- id: llm-pi-ai
  config:
    providers:
      hub-deepseek:
        apiKeyEnv: AI_PROXY_HUB_API_KEY
        api: openai-completions
        baseURL: ${origin}/api/deepseek/v1
        compat:
          supportsDeveloperRole: false
          maxTokensField: max_tokens
        models:
          - id: deepseek-flash
            contextWindow: 1048576
            maxTokens: 393216
            input: [text, image]
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              low: low
              high: high
              max: max`;
  return <PageBody isDocument={true} className={styles['manual-page']}>
    <p className={styles['manual-intro']}>{t('manual.dsh.intro')}</p>
    <section><h3>{t('manual.dsh.setup.title')}</h3><p>{t('manual.dsh.setup.body')}</p>
      <CopyBlock code={`export AI_PROXY_HUB_API_KEY='cpx_REPLACE_WITH_YOUR_HUB_KEY'\ndsh web`} />
      <p>{t('manual.dsh.discovery')}</p><CopyBlock code={`${origin}/api/v1/models\n${origin}/api/deepseek/v1/models\n${origin}/api/self-host/v1/models`} />
    </section>
    <section><h3>{t('manual.dsh.config.title')}</h3><p>{t('manual.dsh.config.body')}</p><CopyBlock code={config} /></section>
    <section><h3>{t('manual.dsh.notes.title')}</h3><p>{t('manual.dsh.notes.body')}</p>
      <a href="https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md" target="_blank" rel="noreferrer">{t('manual.dsh.official')}</a>
    </section>
  </PageBody>;
}
