import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { useState } from 'react';
import { useT } from '../i18n/i18n';
import { CodeTab, CopyBlock } from './Code';
import {
  CODEX_DEFAULT_CONFIG_FILE,
  CODEX_INSTALL_PS_PATH,
  CODEX_INSTALL_SH_PATH,
  CODEX_LOCAL_CONFIG_FILE,
  CODEX_LOCAL_PROFILE,
  CODEX_MANUAL_OS_ORDER,
  CODEX_PREVIEW_CONFIG_FILE,
  CODEX_PREVIEW_PROFILE,
  CODEX_PROD_CONFIG_FILE,
  CODEX_PROD_PROFILE,
  CODEX_TOKEN_FILE_PATH,
  codexManualCatalogSetupCommands,
  codexManualConfigToml,
  codexManualProviderToml,
  CodexManualOs,
} from '../../../../server/src/codexSetup';

function pageOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : '';
}

const OS_TAB_LABEL_KEYS: Record<CodexManualOs, string> = {
  macos: 'manual.codex.tab.macos',
  windows: 'manual.codex.tab.windows',
  linux: 'manual.codex.tab.linux',
};

export function CodexPage() {
  const t = useT();
  const origin = pageOrigin();
  const shellInstaller = `${origin}${CODEX_INSTALL_SH_PATH}`;
  const powershellInstaller = `${origin}${CODEX_INSTALL_PS_PATH}`;
  const codexCliUrl = 'https://github.com/openai/codex#quickstart';
  const modelGuidanceUrl = 'https://developers.openai.com/api/docs/guides/latest-model';

  const [manualOs, setManualOs] = useState<CodexManualOs>('macos');

  const unixInstall = `sh -c "$(curl -fsSL ${shellInstaller})"`;
  const windowsInstall = `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '${powershellInstaller}' | iex"`;

  const profileUsage = `codex --profile ${CODEX_PROD_PROFILE}
codex --profile ${CODEX_PREVIEW_PROFILE}
codex --profile ${CODEX_LOCAL_PROFILE}`;

  const defaultUsage = `# The installer merges the selected profile settings into:
${CODEX_DEFAULT_CONFIG_FILE}

# Then start Codex without --profile:
codex`;

  const installedFiles = `${CODEX_DEFAULT_CONFIG_FILE}
${CODEX_TOKEN_FILE_PATH}
${CODEX_PROD_CONFIG_FILE}
${CODEX_PREVIEW_CONFIG_FILE}
${CODEX_LOCAL_CONFIG_FILE}
`;

  const manualSetupTabs: CodeTab[] = CODEX_MANUAL_OS_ORDER.map((os) => ({
    id: os,
    label: t(OS_TAB_LABEL_KEYS[os]),
    code: codexManualCatalogSetupCommands(os),
  }));
  const manualConfigTabs: CodeTab[] = CODEX_MANUAL_OS_ORDER.map((os) => ({
    id: os,
    label: t(OS_TAB_LABEL_KEYS[os]),
    code: codexManualConfigToml(os),
  }));

  const manualProviderTabs: CodeTab[] = CODEX_MANUAL_OS_ORDER.map((os) => ({
    id: os,
    label: t(OS_TAB_LABEL_KEYS[os]),
    code: codexManualProviderToml(os),
  }));

  return (
    <PageBody isDocument={true} className={`${styles['manual-page']} codex-manual-page`}>
      <p className={styles['manual-intro']}>{t('manual.codex.intro')}</p>

      <section>
        <h3>{t('manual.codex.section.codexInstall')}</h3>
        <p>{t('manual.codex.codexInstall.body')}</p>
        <a className={styles['manual-inline-link']} href={codexCliUrl} target="_blank" rel="noreferrer">
          {t('manual.codex.codexInstall.link')}
        </a>
      </section>

      <section>
        <h3>{t('manual.codex.section.install')}</h3>
        <p>{t('manual.codex.install.body')}</p>
        <h4>{t('manual.codex.install.unix')}</h4>
        <CopyBlock code={unixInstall} />
        <h4>{t('manual.codex.install.windows')}</h4>
        <CopyBlock code={windowsInstall} />
      </section>

      <section>
        <h3>{t('manual.codex.section.files')}</h3>
        <p>{t('manual.codex.files.body')}</p>
        <CopyBlock code={installedFiles} />
      </section>

      <section>
        <h3>{t('manual.codex.section.profile')}</h3>
        <p>{t('manual.codex.profile.body')}</p>
        <CopyBlock code={profileUsage} />
      </section>

      <section>
        <h3>{t('manual.codex.section.manual')}</h3>
        <p>{t('manual.codex.manual.body')}</p>
        <CopyBlock tabs={manualSetupTabs} tablistLabel={t('manual.codex.tablist.setup')} activeTabId={manualOs} onTabChange={(id) => setManualOs(id as CodexManualOs)} />
        <h4>{t('manual.codex.manual.profileDestination')}</h4>
        <CopyBlock tabs={manualConfigTabs} tablistLabel={t('manual.codex.tablist.config')} activeTabId={manualOs} onTabChange={(id) => setManualOs(id as CodexManualOs)} />
        <h4>{t('manual.codex.manual.providerDestination')}</h4>
        <CopyBlock tabs={manualProviderTabs} tablistLabel={t('manual.codex.tablist.providers')} activeTabId={manualOs} onTabChange={(id) => setManualOs(id as CodexManualOs)} />
      </section>

      <section>
        <h3>{t('manual.codex.section.switching')}</h3>
        <p>{t('manual.codex.switching.body')}</p>
        <p>
          <strong>{t('manual.codex.switching.warning')}</strong>
        </p>
        <p>
          {t('manual.codex.switching.continue')}
          <code>{t('manual.codex.switching.continue.example')}</code>
        </p>
        <h4>{t('manual.codex.switching.sessions.title')}</h4>
        <ol>
          <li>
            {t('manual.codex.switching.sessions.resume.desc')}
            <code>{t('manual.codex.switching.sessions.resume.cmd')}</code>
          </li>
          <li>
            {t('manual.codex.switching.sessions.files.desc')}
            <code>{t('manual.codex.switching.sessions.files.cmd')}</code>
          </li>
          <li>
            {t('manual.codex.switching.sessions.files.windows.desc')}
            <code>{t('manual.codex.switching.sessions.files.windows.cmd')}</code>
          </li>
        </ol>
        <a className={styles['manual-inline-link']} href={modelGuidanceUrl} target="_blank" rel="noreferrer">
          {t('manual.codex.switching.link')}
        </a>
      </section>

      <section>
        <h3>{t('manual.codex.section.default')}</h3>
        <p>{t('manual.codex.default.body')}</p>
        <CopyBlock code={defaultUsage} />
      </section>

    </PageBody>
  );
}
