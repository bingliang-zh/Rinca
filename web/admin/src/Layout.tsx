import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Layout as SharedLayout, TrustedLanBadge, usePageLoading } from '@hub/shared';
import topbarStyles from '@hub/shared/components/Layout.module.css';
import { CircularProgress } from '@mui/material';
import metadata from '../../../app-metadata.json';
import { api } from './api';
import { clearProviderDiagnosticsCache } from './providerCache';
import { AppearanceToggle } from './AppearanceSwitch';
import {
  HARDWARE_REFRESH_EVENT,
  HardwareRefreshDisc,
  type HardwareRefreshDetail,
} from './hwRefreshDisc';
import { useAppearance } from './theme';
import { ApiKeyNameVisibilityProvider, useApiKeyNameVisibility } from './apiKeyNameVisibility';
import { ApiKeyNameVisibilitySwitch } from './ApiKeyNameVisibilitySwitch';
import { RuntimeProvider, useRuntime } from './runtime';
import { ReadIndicator } from './components/common/ReadIndicator';

const NAV = [
  { to: '/', label: 'Dashboard', glyph: 'DSH' },
  { to: '/providers', label: 'Providers', glyph: 'PRV' },
  { to: '/usage', label: 'Usage', glyph: 'USG' },
  { to: '/pricing', label: 'Pricing', glyph: 'PRC' },
  { to: '/comfyui', label: 'ComfyUI operations', glyph: 'CUI' },
  { to: '/hardware', label: 'Hardware Control Panel', glyph: 'HW' },
];

export function Layout() {
  return (
    <ApiKeyNameVisibilityProvider>
      <RuntimeProvider><AdminLayout /></RuntimeProvider>
    </ApiKeyNameVisibilityProvider>
  );
}

function AdminLayout() {
  const location = useLocation();
  const { loading: pageLoading } = usePageLoading();
  const { isDark, toggle: toggleAppearance } = useAppearance();
  const { showKeyNames, toggle: toggleKeyNames } = useApiKeyNameVisibility();
  const { trustedLanMode, readState: runtimeState, refresh: refreshRuntime } = useRuntime();
  const onHardwareRoute = location.pathname.startsWith('/hardware');
  const [hardwareRefresh, setHardwareRefresh] = useState<HardwareRefreshDetail | null>(null);
  useEffect(() => {
    if (!onHardwareRoute) {
      setHardwareRefresh(null);
      return;
    }
    const onHardwareRefresh = (event: Event) => {
      setHardwareRefresh((event as CustomEvent<HardwareRefreshDetail>).detail);
    };
    window.addEventListener(HARDWARE_REFRESH_EVENT, onHardwareRefresh);
    return () => window.removeEventListener(HARDWARE_REFRESH_EVENT, onHardwareRefresh);
  }, [onHardwareRoute]);
  const title = location.pathname.startsWith('/providers')
    ? 'Providers'
    : location.pathname.startsWith('/usage')
      ? 'Usage'
    : location.pathname.startsWith('/pricing')
      ? 'Pricing'
    : location.pathname.startsWith('/hardware')
      ? 'Hardware Control Panel'
    : location.pathname.startsWith('/comfyui')
      ? 'ComfyUI operations'
      : 'Dashboard';
  return (
    <SharedLayout
      brand="AI PROXY HUB"
      nav={NAV}
      title={title}
      areaTag="ADMIN"
      titleRight={pageLoading
        ? <CircularProgress size="small" className={topbarStyles.topbarLoading}
        data-topbar-loading="" aria-label="Updating page data" />
        : onHardwareRoute && hardwareRefresh
          ? <HardwareRefreshDisc
            key={`${hardwareRefresh.at}:${hardwareRefresh.nextMs}`}
            nextMs={hardwareRefresh.nextMs}
            updatedAt={hardwareRefresh.updatedAt}
          />
          : undefined}
      version={metadata.version}
      collapseKey="ai-proxy-hub.admin.sidebar-collapsed"
      topbarRight={
        <>
          <AppearanceToggle
            isDark={isDark}
            onChange={toggleAppearance}
            label="Toggle light/dark appearance"
            title={`Toggle light/dark appearance: ${isDark ? 'Dark' : 'Light'}`}
          />
          <ApiKeyNameVisibilitySwitch showKeyNames={showKeyNames} onChange={toggleKeyNames} />
          {trustedLanMode ? (
            <TrustedLanBadge warning="[WARN]" body="AUTH OFF · LAN ONLY" />
          ) : trustedLanMode === false ? <>
            <a className={topbarStyles.topbarButton} href="/app/" target="_blank" rel="noreferrer">User app ↗</a>
            <button
              className={topbarStyles.topbarButton}
              onClick={() => {
                if (window.confirm('Sign out of every browser and device, including this one? You will need to log in again.')) {
                  clearProviderDiagnosticsCache();
                  api.revokeAllSessions();
                }
              }}
            >
              Sign out everywhere
            </button>
            <button className={topbarStyles.topbarButton} onClick={() => { clearProviderDiagnosticsCache(); void api.logout(); }}>Logout</button>
          </> : <button className={topbarStyles.topbarButton} onClick={() => void refreshRuntime()} aria-label="Retry runtime status"><ReadIndicator state={runtimeState} label="Runtime status" /></button>}
        </>
      }
    >
      <Outlet />
    </SharedLayout>
  );
}
