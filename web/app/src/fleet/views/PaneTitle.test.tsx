// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentApi, type AgentState } from '../../harness/api';
import { LangProvider } from '../../i18n/i18n';
import { SessionsProvider } from '../sessions';
import { DeviceNamesProvider } from '../DeviceNames';
import { PaneState } from './PaneTitle';

vi.mock('../usePreviewDevices', () => ({
  default: () => ({
    devices: [{ id: 'mac-studio', name: 'Studio', platform: 'darwin', online: true, managed: false }],
    order: { ids: [], ready: true, error: null, retry: () => { /* no-op */ }, move: () => false },
    error: '',
    rename: async () => { /* no-op */ },
    disconnect: async () => { /* no-op */ },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([['off', 'off'], [undefined, '-']])('renders the Gateway thinking level %s as %s after a list refresh', async (thinkingLevel, label) => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ id: 'opened', name: 'Previous title', model: { provider: 'bl', id: 'gpt-6-luna' }, thinkingLevel }))
    .mockResolvedValueOnce(Response.json({ sessions: [{ id: 'opened', name: 'test', modified: '2026-01-01T00:00:00Z' }] })));
  const detail = await agentApi('', '').session('opened');
  const knownSessions = new Map([['legacy-default|opened', detail.state]]);
  const ui = render(<LangProvider><SessionsProvider knownSessions={knownSessions} selectRuntime={() => {}}
    startSession={async () => {}} openDeviceSession={() => {}}>
    <PaneState session="opened" />
  </SessionsProvider></LangProvider>);
  expect(await ui.findByText(`bl/gpt-6-luna · ${label} · test`)).toBeTruthy();
});

it('reads an unbound draft pane through the selected runtime that created its session', async () => {
  // The reported failure: a draft pane sends its first message, the session is
  // created on the selected runtime, but the header keeps showing the raw id
  // because it looked the session up under a different runtime key.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/ticket')
    ? Response.json({ ticket: 'x'.repeat(43) })
    : Response.json({ sessions: [{ id: 'created', name: 'Renamed by Pi', modified: '2026-01-01T00:00:00Z' }] })));
  const ui = render(<LangProvider><SessionsProvider runtime="managed" selectRuntime={() => {}}
    startSession={async () => {}} openDeviceSession={() => {}}>
    <PaneState session="created" runtime={null} />
  </SessionsProvider></LangProvider>);
  expect(await ui.findByLabelText('Renamed by Pi')).toBeTruthy();
});

it('leads the pane marquee with the device the session belongs to', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/ticket')
    ? Response.json({ ticket: 'x'.repeat(43) })
    : Response.json({ sessions: [{ id: 'job', name: 'Build fix', modified: '2026-01-01T00:00:00Z' }] })));
  const knownSessions = new Map<string, AgentState>();
  knownSessions.set('mac-studio|job', {
    id: 'job', title: 'Build fix', status: 'idle', updatedAt: 0, queue: [], compact: '', autoRename: { enabled: false, turns: 0, checking: false },
    selection: { modelKey: 'anthropic/claude', thinkingLevel: 'high' }, needsRecovery: false, interrupted: false,
    budget: { usedTokens: 0, elapsedMs: 0 },
  });
  const ui = render(<LangProvider><DeviceNamesProvider><SessionsProvider runtime="mac-studio" selectRuntime={() => {}} knownSessions={knownSessions}
    startSession={async () => {}} openDeviceSession={() => {}}>
    <PaneState session="job" runtime="mac-studio" />
  </SessionsProvider></DeviceNamesProvider></LangProvider>);
  expect(await ui.findByLabelText('Studio · anthropic/claude · high · Build fix')).toBeTruthy();
});
