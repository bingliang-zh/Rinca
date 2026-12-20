import styles from './manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { useT } from './i18n/i18n';
import {
  CLAUDE_CODE_SMOKE_OK,
  claudeCodeDefaultAvailableModels,
  claudeCodeDefaultRoles,
  claudeCodeSettingsJson,
} from '../../../server/src/claudeCodeSetup';

export function FaqPage() {
  const t = useT();

  const prodConfig = claudeCodeSettingsJson(
    'https://api.your-domain.com/api',
    'cpx_your_api_key_here',
    claudeCodeDefaultRoles(),
    claudeCodeDefaultAvailableModels(),
  );

  const stateShape = `{
  "customApiKeyResponses": {
    "approved": [],
    "rejected": ["<key-fingerprint>"]
  }
}`;

  return (
    <PageBody isDocument={true} className={styles['faq-page']}>
      <section>
        <h3>{t('faq.claude.title')}</h3>
        <h4>{t('faq.claude.symptom.title')}</h4>
        <p>
          {t('faq.claude.symptom.before')} <code>~/.claude/settings.json</code> {t('faq.claude.symptom.after')}
        </p>
      </section>

      <section>
        <h4>{t('faq.claude.config.title')}</h4>
        <p>
          {t('faq.claude.config.before')} <code>/v1/messages</code> {t('faq.claude.config.middle')} <code>/api</code>.
        </p>
        <CodeBlock code={prodConfig} />
        <p>
          {t('faq.claude.config.dont.before')} <code>ANTHROPIC_BASE_URL</code> {t('faq.claude.config.dont.middle')} <code>https://api.your-domain.com/api/v1</code>. {t('faq.claude.config.dont.after')} <code>/api/v1/v1/messages</code>.
        </p>
      </section>

      <section>
        <h4>{t('faq.claude.root.title')}</h4>
        <p>
          {t('faq.claude.root.before')} <code>~/.claude.json</code>. {t('faq.claude.root.middle')} <code>customApiKeyResponses.rejected</code>, {t('faq.claude.root.after')} <code>~/.claude/settings.json</code> {t('faq.claude.root.end')}
        </p>
        <CodeBlock code={stateShape} />
      </section>

      <section>
        <h4>{t('faq.claude.fix.title')}</h4>
        <ol className={styles['faq-steps']}>
          <li>{t('faq.claude.fix.step1')} <code>~/.claude.json</code>.</li>
          <li>{t('faq.claude.fix.step2.before')} <code>customApiKeyResponses.rejected</code> {t('faq.claude.fix.step2.middle')} <code>customApiKeyResponses.approved</code>.</li>
          <li>{t('faq.claude.fix.step3')}</li>
        </ol>
        <p>{t('faq.claude.fix.restart')}</p>
      </section>

      <section>
        <h4>{t('faq.claude.verify.title')}</h4>
        <CodeBlock code="claude auth status --text" />
        <p>
          {t('faq.claude.verify.expected')} <code>Auth token: ANTHROPIC_AUTH_TOKEN</code> {t('faq.common.and')} <code>Anthropic base URL: https://api.your-domain.com/api</code>.
        </p>
        <CodeBlock code={`claude -p "Reply exactly: ${CLAUDE_CODE_SMOKE_OK}" --max-turns 1 --output-format json`} />
        <p>
          {t('faq.claude.verify.success')}
        </p>
      </section>
    </PageBody>
  );
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className={styles['manual-code']}>
      <pre>{code}</pre>
    </div>
  );
}
