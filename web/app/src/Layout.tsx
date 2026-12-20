import { Outlet, useLocation } from 'react-router-dom';
import { Layout as SharedLayout, TrustedLanBadge, usePageLoading } from '@hub/shared';
import topbarStyles from '@hub/shared/components/Layout.module.css';
import { CircularProgress } from '@mui/material';
import metadata from '../../../app-metadata.json';
import { useAccent, useAppearance } from './theme';
import { useT, useLang } from './i18n/i18n';
import { useConfig } from './config';
import { AppearanceToggle } from './AppearanceSwitch';
import styles from './Layout.module.css';

export function Layout({ token, onLogout, trustedLan = false }: { token: string; onLogout: () => void; trustedLan?: boolean }) {
  const loc = useLocation();
  const { preset, cycle } = useAccent();
  const { isDark, toggle: toggleAppearance } = useAppearance();
  const { lang, toggle } = useLang();
  const t = useT();
  const { loading: pageLoading } = usePageLoading();
  const cfg = useConfig(token);
  const comfyuiEnabled = !!cfg?.comfyui?.enabled;

  const NAV = [
    { to: '/chat',   label: t('nav.chat'),   glyph: 'CHT' },
    { to: '/fleet', label: t('nav.workspace'), glyph: 'FLT' },
    { to: '/image',  label: t('nav.image'),  glyph: 'IMG' },
    { to: '/tts', label: t('nav.speech'), glyph: 'TTS' },
    ...(comfyuiEnabled ? [{ to: '/comfyui', label: t('nav.comfyui'), glyph: 'CUI' }] : []),
    { to: '/usage',  label: t('nav.usage'),  glyph: 'USG' },
    { to: '/pricing', label: t('nav.pricing'), glyph: 'PRC' },
    {
      to: '/manual',
      label: t('nav.manual'),
      glyph: 'MAN',
      children: [
        { to: '/manual/api', label: t('nav.manual.api'), glyph: 'API' },
        { to: '/manual/codex', label: t('nav.manual.codex'), glyph: 'CDX' },
        { to: '/manual/claude-code', label: t('nav.manual.claude'), glyph: 'CC' },
        { to: '/manual/deepseek-harness', label: t('nav.manual.dsh'), glyph: 'DSH' },
        { to: '/manual/hermes', label: t('nav.manual.hermes'), glyph: 'H' },
        { to: '/manual/comfyui-cli', label: t('nav.manual.comfyui'), glyph: 'CUI' },
        { to: '/manual/media-api', label: t('nav.manual.mediaApi'), glyph: 'MDA' },
      ],
    },
    { to: '/faq', label: 'FAQ', glyph: 'FAQ' },
    { to: '/changelog', label: t('page.changelog.title'), glyph: 'LOG' },
  ];

  const TITLES: Record<string, string> = {
    '/chat':   t('page.chat.title'),
    '/chat/history': t('page.chat.title'),
    '/agent': t('page.agent.title'),
    '/agent/history': t('page.agent.title'),
    '/agent/settings': t('page.agent.title'),
    '/fleet': t('page.workspace.title'),
    '/image':  t('page.image.title'),
    '/image/history': t('page.image.title'),
    '/tts': t('page.speech.title'),
    '/tts/history': t('page.speech.title'),
    '/comfyui': t('page.comfyui.title'),
    '/usage/llm': t('page.usage.title'),
    '/usage/img-gen': t('page.usage.title'),
    '/usage/comfyui': t('page.usage.title'),
    '/pricing': t('page.pricing.title'),
    '/changelog': t('page.changelog.title'),
    '/faq': 'FAQ',
    '/manual': t('page.manual.title'),
    '/manual/api/chat': t('page.manual.api.title'),
    '/manual/api/responses': t('page.manual.api.title'),
    '/manual/api/images': t('page.manual.api.title'),
    '/manual/claude-code': t('page.manual.claude.title'),
    '/manual/codex': t('page.manual.codex.title'),
    '/manual/comfyui-cli': t('page.manual.comfyui.title'),
    '/manual/deepseek-harness': t('page.manual.dsh.title'),
    '/manual/hermes': t('page.manual.hermes.title'),
    '/manual/media-api': t('page.manual.mediaApi.title'),
  };
  const title = TITLES[loc.pathname] ?? '';

  return (
    <SharedLayout
      brand={t('topbar.brand')}
      nav={NAV}
      title={title}
      titleRight={pageLoading ? <CircularProgress size="small" className={topbarStyles.topbarLoading}
        data-topbar-loading="" aria-label={t('topbar.loading')} /> : undefined}
      version={metadata.version}
      collapseKey="ai-proxy-hub.app.sidebar-collapsed"
      labels={{ expandSidebar: t('shell.expandSidebar'), collapseSidebar: t('shell.collapseSidebar'),
        openMenu: t('shell.openMenu'), closeMenu: t('shell.closeMenu'), expandSection: t('shell.expandSection'),
        collapseSection: t('shell.collapseSection'), version: t('shell.version') }}
      topbarRight={
        <>
          <button
            className={`theme-cycle ${topbarStyles.topbarButton} ${styles.topbarControl} ${styles.themeCycle}`}
            onClick={cycle}
            data-tooltip={`${t('topbar.theme.title')}: ${t(`theme.${preset.id}`)} — ${t('topbar.theme.cycleHint')}`}
          >
            <span className={`theme-swatch ${styles.themeSwatch}`} style={{ background: preset.hex }} />
            {t(`theme.${preset.id}`)}
          </button>
          <AppearanceToggle
            isDark={isDark}
            onChange={toggleAppearance}
            label={t('topbar.appearance.toggle')}
            title={`${t('topbar.appearance.toggle')}: ${isDark ? t('appearance.dark') : t('appearance.light')}`}
          />
          <button
            className={`lang-toggle ${topbarStyles.topbarButton} ${styles.topbarControl} ${styles.languageToggle}`}
            onClick={toggle}
            data-tooltip={t('topbar.lang.toggleHint')}
          >
            {lang === 'en' ? 'EN' : 'ZH'}
          </button>
          {token ? (
            <>
              <span className={`${topbarStyles.topbarTag} ${styles.topbarControl}`} data-tooltip={`Key: ${token.slice(0, 12)}…`}>
                <span className={topbarStyles.topbarTagGlyph}>{t('topbar.key')}</span>
                {token.slice(0, 8)}…
              </span>
              <button className={`${topbarStyles.topbarButton} ${styles.topbarControl}`} onClick={onLogout}>{t('common.logout')}</button>
            </>
          ) : trustedLan ? (
            <TrustedLanBadge warning={t('topbar.warning')} body={t('topbar.trustedLan')} />
          ) : null}
        </>
      }
    >
      <Outlet />
    </SharedLayout>
  );
}
