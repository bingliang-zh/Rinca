import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { historyCacheScope } from '../../../web/app/src/historyCacheScope';
import WorkspaceApp from '../../../web/app/src/fleet/App.jsx';
import { createStoryFixture } from './storybookFixtures.js';
import HubShellPreview from './HubShellPreview.tsx';

/* Captured before any story writes a language, so a story can put the user's
   own preference back when it finishes. */
const langBeforeStories = localStorage.getItem('ai-proxy-hub.app.lang');
export const DEFAULT_WORKSPACE_PREVIEW_TOKEN = 'storybook-workspace-fixture';

export type WorkspacePreviewArgs = {
  width?: number, height?: number, sessionCount?: number, deviceCount?: number,
  view?: 'sessions' | 'chat' | 'tui' | 'kanban' | 'devices', lang?: 'zh' | 'en' | null,
  flow?: boolean, hubShell?: boolean, modelCount?: number, bar?: ReactNode, workspaceId?: string,
  entry?: string,
  prepare?: 'loading' | 'error', rejectSessionDeletion?: boolean, sharedOrder?: boolean, connectionAvailable?: boolean, piImagePreview?: boolean,
  replyNotification?: boolean, upgradableDevice?: boolean, flowDevices?: boolean, touchDialogs?: boolean, emptyChat?: boolean, staleGatewayPrompt?: boolean, piState?: boolean,
  statusPlan?: string[] | null,
  /** Live socket, but the Hub ends every session stream: the pane sits in its reconnecting state. */
  endSessionStreams?: boolean,
};

export default function WorkspacePreview({ width = 900, height = 480, view = 'sessions', sessionCount = 6,
  deviceCount = 3, flow = false, flowDevices = false, hubShell = false, lang = null, modelCount = 0, bar, workspaceId, entry = '/workspace', prepare, rejectSessionDeletion,
  sharedOrder = false, connectionAvailable = true, piImagePreview = false, replyNotification = false, upgradableDevice = false, touchDialogs = false, emptyChat = false, staleGatewayPrompt = false, piState = false, statusPlan = null, endSessionStreams = false }: WorkspacePreviewArgs) {
  const [fixtureKey, setFixtureKey] = useState('');
  const realtime = useRef<ReturnType<typeof createStoryFixture>['realtime'] | null>(null);
  const available = useRef(connectionAvailable);
  available.current = connectionAvailable;
  const key = `${view}:${sessionCount}:${deviceCount}:${flow}:${flowDevices}:${hubShell}:${lang}:${modelCount}:${workspaceId ?? ''}:${entry}:${prepare ?? ''}:${rejectSessionDeletion ?? ''}:${sharedOrder}:${piImagePreview}:${replyNotification}:${upgradableDevice}:${touchDialogs}:${emptyChat}:${staleGatewayPrompt}:${statusPlan?.join(',') ?? ''}`,
    token = modelCount ? `storybook-workspace-models-${modelCount}` : DEFAULT_WORKSPACE_PREVIEW_TOKEN;
  /* LangProvider reads the language while it mounts, which happens before any
     effect runs, so a story's language has to be in place during the render. */
  if (lang) localStorage.setItem('ai-proxy-hub.app.lang', lang);
  useEffect(() => {
    const original = window.fetch, originalSocket = window.WebSocket;
    const fixture = createStoryFixture({ view, sessionCount, deviceCount, flow, flowDevices, modelCount, workspaceId, prepare, rejectSessionDeletion, sharedOrder, piImagePreview, replyNotification, upgradableDevice, touchDialogs, emptyChat, staleGatewayPrompt, piState, statusPlan: statusPlan ?? undefined });
    const root = document.documentElement, previousStyle = root.style.cssText;
    const previousAppearance = root.dataset.appAppearance;
    const names = hubShell ? ['appearance', 'accent', 'sidebar-collapsed', 'sidebar-collapsed:group'] : [];
    const preferences: [string, string | null][] =
      names.map(name => [`ai-proxy-hub.app.${name}`, localStorage.getItem(`ai-proxy-hub.app.${name}`)]);
    const storageKey = `ai-proxy-hub.workspace.runtime.${historyCacheScope(token)}`;
    let stored: string | null = null;
    try { stored = localStorage.getItem(storageKey); localStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
    window.fetch = fixture.fetch;
    realtime.current = fixture.realtime;
    fixture.realtime.setAvailable(available.current);
    window.WebSocket = fixture.realtime.wrapWebSocket(originalSocket);
    setFixtureKey(key);
    return () => {
      window.fetch = original; window.WebSocket = originalSocket; realtime.current = null; fixture.dispose();
      for (const [key, value] of preferences) {
        if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
      }
      if (lang) {
        if (langBeforeStories === null) localStorage.removeItem('ai-proxy-hub.app.lang');
        else localStorage.setItem('ai-proxy-hub.app.lang', langBeforeStories);
      }
      if (hubShell) {
        root.style.cssText = previousStyle;
        if (previousAppearance === undefined) delete root.dataset.appAppearance;
        else root.dataset.appAppearance = previousAppearance;
      }
      try { if (stored) localStorage.setItem(storageKey, stored); else localStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
    };
  }, [key, view, sessionCount, deviceCount, flow, flowDevices, hubShell, lang, modelCount, workspaceId, entry, prepare, rejectSessionDeletion, sharedOrder, piImagePreview, replyNotification, upgradableDevice, touchDialogs, emptyChat, staleGatewayPrompt, piState, statusPlan]);
  useEffect(() => { realtime.current?.setAvailable(connectionAvailable); }, [connectionAvailable]);
  useEffect(() => { realtime.current?.setEndSessions(endSessionStreams); }, [endSessionStreams]);
  return <LangProvider><div style={{ padding: 16, overflow: 'auto', height: '100dvh' }}>
    {hubShell ? fixtureKey === key && <>{bar}<HubShellPreview key={key} {...{ token, width, height, entry }} /></>
      : <div className="ws" style={{ width, height, maxWidth: '100%' }} data-workspace-story>
        {bar}
        {fixtureKey === key && <WorkspaceApp key={key} token={token} workspaceId={workspaceId ?? 'story-preview'} />}
      </div>}
  </div></LangProvider>;
}
