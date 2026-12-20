import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { Link } from 'react-router-dom';
import { useT } from '../i18n/i18n';
import { CopyBlock } from './Code';
import {
  CLAUDE_CODE_DEFAULT_MODELS,
  CLAUDE_CODE_EXAMPLE_API_KEY,
  CLAUDE_CODE_INSTALL_PS_PATH,
  CLAUDE_CODE_INSTALL_SH_PATH,
  CLAUDE_PROD_BASE_URL,
  claudeCodeContextWindowTable,
  claudeCodeDefaultAvailableModels,
  claudeCodeDefaultRoles,
  claudeCodeSettingsJson,
  claudeCodeSmokeCommand,
  claudeCodeVerifyCommands,
} from '../../../../server/src/claudeCodeSetup';

function pageOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export function ClaudeCodePage() {
  const t = useT();
  const origin = pageOrigin();
  const shellInstaller = `${origin}${CLAUDE_CODE_INSTALL_SH_PATH}`;
  const powershellInstaller = `${origin}${CLAUDE_CODE_INSTALL_PS_PATH}`;
  const claudeCodeSetupUrl = 'https://docs.anthropic.com/en/docs/claude-code/setup';

  const unixInstall = `sh -c "$(curl -fsSL ${shellInstaller})"`;
  const windowsInstall = `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '${powershellInstaller}' | iex"`;

  const installedFiles = `~/.claude/settings.json
~/.claude/settings.json.backup.YYYYMMDD-HHMMSS`;

  // Everything quoted below is generated from the shared claudeCodeSetup
  // module so the manual cannot drift from what the installers write.
  const expectedSettings = claudeCodeSettingsJson(
    CLAUDE_PROD_BASE_URL,
    CLAUDE_CODE_EXAMPLE_API_KEY,
    claudeCodeDefaultRoles(),
    claudeCodeDefaultAvailableModels(),
  );
  const verifyCommands = claudeCodeVerifyCommands(CLAUDE_CODE_DEFAULT_MODELS.opus);
  const effortCommand = claudeCodeSmokeCommand(CLAUDE_CODE_DEFAULT_MODELS.opus, 'max', 'CLAUDE_EFFORT_OK');
  const contextWindowTable = claudeCodeContextWindowTable();

  return (
    <PageBody isDocument={true} className={`${styles['manual-page']} claude-code-manual-page`}>
      <p className={styles['manual-intro']}>{t('manual.claude.intro')}</p>

      <section>
        <h3>{t('manual.claude.section.claudeInstall')}</h3>
        <p>{t('manual.claude.claudeInstall.body')}</p>
        <a className={styles['manual-inline-link']} href={claudeCodeSetupUrl} target="_blank" rel="noreferrer">
          {t('manual.claude.claudeInstall.link')}
        </a>
      </section>

      <section>
        <h3>{t('manual.claude.section.install')}</h3>
        <p>{t('manual.claude.install.body')}</p>
        <h4>{t('manual.claude.install.unix')}</h4>
        <CopyBlock code={unixInstall} />
        <h4>{t('manual.claude.install.windows')}</h4>
        <CopyBlock code={windowsInstall} />
      </section>

      <section>
        <h3>{t('manual.claude.section.files')}</h3>
        <p>{t('manual.claude.files.body')}</p>
        <CopyBlock code={installedFiles} />
      </section>

      <section>
        <h3>{t('manual.claude.section.settings')}</h3>
        <p>{t('manual.claude.settings.body')}</p>
        <CopyBlock code={expectedSettings} />
      </section>

      <section>
        <h3>{t('manual.claude.section.contextWindow')}</h3>
        <p>{t('manual.claude.contextWindow.body')}</p>
        <CopyBlock code={contextWindowTable} />
        <p>{t('manual.claude.contextWindow.verification')}</p>
        <p>{t('manual.claude.contextWindow.advanced')}</p>
      </section>

      <section>
        <h3>{t('manual.claude.section.vscode')}</h3>
        <p>{t('manual.claude.vscode.body')}</p>
      </section>

      <section>
        <h3>{t('manual.claude.section.effort')}</h3>
        <p>{t('manual.claude.effort.body')}</p>
        <CopyBlock code={effortCommand} />
      </section>

      <section>
        <h3>{t('manual.claude.section.verify')}</h3>
        <p>{t('manual.claude.verify.body')}</p>
        <CopyBlock code={verifyCommands} />
      </section>

      <section>
        <h3>{t('manual.claude.section.troubleshoot')}</h3>
        <p>{t('manual.claude.troubleshoot.body')}</p>
        <p>
          <Link className={styles['manual-inline-link']} to="/faq">
            {t('manual.claude.troubleshoot.link')}
          </Link>
        </p>
      </section>
    </PageBody>
  );
}
