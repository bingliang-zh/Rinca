// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyNameVisibilityProvider } from '../apiKeyNameVisibility';
import pingStyles from '../components/ProviderPingResults.module.css';
import { api, type AdminPreflightJobSnapshot, type StatsResponse } from '../api';
import { RuntimeProvider } from '../runtime';
import { Dashboard } from './Dashboard';
import dashboardStyles from './Dashboard.module.css';

const EMPTY_STATS: StatsResponse = {
  models: [],
  grandTotal: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    requests: 0,
  },
  keys: [],
  pricingTable: {},
};

const QUICK_PROFILES = {
  'self-host': 'quick',
  'openai-codex': 'quick',
  copilot: 'quick',
} as const;

function idleSnapshot(): AdminPreflightJobSnapshot {
  return {
    runId: null,
    phase: 'idle',
    profiles: QUICK_PROFILES,
    resultStatus: null,
    startedAt: null,
    updatedAt: '2026-09-02T00:00:00.000Z',
    completedAt: null,
    error: null,
    revision: 1,
    nodes: [],
    report: null,
  };
}

describe('Dashboard preflight coverage draft', () => {
  let onPreflightSnapshot: ((snapshot: AdminPreflightJobSnapshot) => void) | null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    onPreflightSnapshot = null;
    vi.spyOn(api, 'providers').mockResolvedValue([{ id: 'self-host', name: 'Self-host', configured: false, available: false }]);
    vi.spyOn(api, 'stats').mockResolvedValue(EMPTY_STATS);
    vi.spyOn(api, 'listKeys').mockResolvedValue([]);
    vi.spyOn(api, 'comfyuiStatus').mockRejectedValue(new Error('not configured'));
    vi.spyOn(api, 'services').mockResolvedValue({
      azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] },
      azureSpeech: { region: 'eastus', configured: true, hasKey: true },
      comfyui: { baseUrl: '', configured: false },
      comfyuiOps: { baseUrl: '', hasToken: false, configured: false },
    });
    vi.spyOn(api, 'preflight').mockResolvedValue(idleSnapshot());
    vi.spyOn(api, 'watchPreflight').mockImplementation((onSnapshot) => {
      onPreflightSnapshot = onSnapshot;
      return () => {};
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ accessMode: 'normal' }),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows every provider in LLM and Extra groups and preserves ComfyUI child permissions', async () => {
    vi.mocked(api.listKeys).mockResolvedValue([{ id: 'key1', name: 'Test key', keyPrefix: 'hub-', createdAt: 1, lastUsedAt: null, enabled: true, providers: {}, extraProviders: { comfyui: true }, capabilities: { 'comfyui.plugins.manage': true, 'comfyui.models.manage': true } }]);
    const patch = vi.spyOn(api, 'patchKey').mockResolvedValue({} as any);
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings · On' }));
    const dialog = screen.getByRole('dialog');
    const llm = within(dialog).getByRole('group', { name: 'LLM providers' });
    const extra = within(dialog).getByRole('group', { name: 'Extra providers' });
    expect(within(llm).getByRole('switch', { name: 'Copilot access' })).toBeTruthy();
    expect(within(llm).getByRole('switch', { name: 'Azure access' })).toBeTruthy();
    expect(within(extra).getAllByRole('switch')).toHaveLength(6);
    const parent = within(extra).getByRole('switch', { name: 'ComfyUI access' });
    const child = within(extra).getByRole('switch', { name: /Manage shared ComfyUI models/ }) as HTMLInputElement;
    fireEvent.click(parent);
    expect(child.disabled).toBe(true);
    expect(child.checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('key1', { extraProviders: { comfyui: false } }));
  });

  it.each([
    ['Azure / Foundry', 'azure-foundry'],
    ['Azure AI Speech', 'azure-speech'],
    ['Breeze TTS', 'breeze-tts'],
    ['ComfyUI', 'comfyui'],
  ])('persists %s access independently of other Extra providers and Azure LLM', async (name, id) => {
    vi.mocked(api.listKeys).mockResolvedValue([{ id: 'key1', name: 'Test key', keyPrefix: 'hub-', createdAt: 1, lastUsedAt: null, enabled: true, providers: { azure: true }, extraProviders: {}, capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': true } }]);
    const patch = vi.spyOn(api, 'patchKey').mockResolvedValue({} as any);
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings · On' }));
    const dialog = screen.getByRole('dialog');
    const extra = within(dialog).getByRole('group', { name: 'Extra providers' });
    const selected = within(extra).getByRole('switch', { name: `${name} access` }) as HTMLInputElement;
    expect(selected.checked).toBe(true);
    fireEvent.click(selected);
    for (const other of ['Azure / Foundry', 'Azure AI Speech', 'Breeze TTS', 'ComfyUI'].filter((value) => value !== name)) {
      expect((within(extra).getByRole('switch', { name: `${other} access` }) as HTMLInputElement).checked).toBe(true);
    }
    expect((within(dialog).getByRole('switch', { name: 'Azure access' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('key1', expect.objectContaining({
      extraProviders: expect.objectContaining({ [id]: false }),
    })));
  });

  it('shows effective grants without allowing edits in trusted LAN mode', async () => {
    vi.mocked(api.listKeys).mockResolvedValue([{ id: 'key1', name: 'Test key', keyPrefix: 'hub-', createdAt: 1, lastUsedAt: null, enabled: true, providers: { azure: false }, extraProviders: { comfyui: false }, capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': false } }]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ accessMode: 'trusted-lan' }) })));
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings · On' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText(/Authentication is disabled/);
    for (const name of ['Azure access', 'ComfyUI access', 'Manage shared ComfyUI models', 'Manage shared ComfyUI plugins']) {
      const toggle = within(dialog).getByRole('switch', { name }) as HTMLInputElement;
      expect(toggle.disabled).toBe(true);
      expect(toggle.checked).toBe(true);
    }
  });

  it('shows DeepSeek status and persists its API-key access switch, while cancel discards edits', async () => {
    vi.mocked(api.providers).mockResolvedValue([{ id: 'deepseek', name: 'DeepSeek official', configured: true, available: true }]);
    vi.mocked(api.listKeys).mockResolvedValue([{ id: 'key1', name: 'Test key', keyPrefix: 'hub-', createdAt: 1, lastUsedAt: null, enabled: true, providers: { deepseek: true }, capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': true } }]);
    const patch = vi.spyOn(api, 'patchKey').mockResolvedValue({} as any);
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings · On' }));
    let dialog = screen.getByRole('dialog');
    const toggle = within(dialog).getByRole('switch', { name: 'DeepSeek access' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect((toggle as HTMLInputElement).disabled).toBe(false);
    const keyEnabled = within(dialog).getByRole('switch', { name: /Key enabled/ });
    fireEvent.click(keyEnabled);
    expect((toggle as HTMLInputElement).disabled).toBe(true);
    expect((toggle as HTMLInputElement).checked).toBe(true);
    (toggle as HTMLInputElement).click();
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(keyEnabled);
    expect((toggle as HTMLInputElement).disabled).toBe(false);
    expect(within(dialog).queryByRole('img', { name: /DeepSeek:/ })).toBeNull();
    expect(screen.getByRole('img', { name: /DeepSeek:/ })).toBeTruthy();
    const modelSwitch = within(dialog).getByRole('switch', { name: /Manage shared ComfyUI models/ });
    const pluginSwitch = within(dialog).getByRole('switch', { name: /Manage shared ComfyUI plugins/ });
    expect(within(dialog).getByRole('switch', { name: /Key enabled/ }).closest(`.${dashboardStyles.keyEnabledRow}`)).toBeTruthy();
    expect(modelSwitch.closest(`.${dashboardStyles.comfyPermissionCard}`)).toBe(pluginSwitch.closest(`.${dashboardStyles.comfyPermissionCard}`));
    expect(modelSwitch.closest(`.${dashboardStyles.comfyPermissionCard}`)).toBeTruthy();
    expect(modelSwitch.closest(`.${dashboardStyles.comfyPermissionRow}`)).not.toBe(pluginSwitch.closest(`.${dashboardStyles.comfyPermissionRow}`));
    expect((modelSwitch as HTMLInputElement).checked).toBe(true);
    expect((pluginSwitch as HTMLInputElement).checked).toBe(false);
    fireEvent.click(modelSwitch);
    fireEvent.click(pluginSwitch);
    expect((within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByLabelText(/I understand this changes the shared ComfyUI runtime/));
    expect((within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Settings · On' }));
    dialog = screen.getByRole('dialog');
    expect((within(dialog).getByRole('switch', { name: /Manage shared ComfyUI models/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole('switch', { name: /Manage shared ComfyUI plugins/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole('switch', { name: 'DeepSeek access' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('key1', expect.objectContaining({ providers: expect.objectContaining({ deepseek: false }) })));
  });

  it('labels Azure Ping results as Azure rather than Self-host', async () => {
    vi.spyOn(api, 'pingProviders').mockResolvedValue({ results: [{
      provider: 'azure', target: 'azure', detail: 'Catalog reachable.', checkedAt: new Date().toISOString(), ok: true, status: 200, durationMs: 1,
    }] });
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);

    fireEvent.click(await screen.findByRole('button', { name: /^Ping$/ }));
    const success = await screen.findByRole('img', { name: 'Ping succeeded' });
    const row = success.closest(`.${pingStyles.row}`)! as HTMLElement;
    expect(within(row).getByText('Azure', { exact: true })).toBeTruthy();
    expect(within(row).queryByText('Self-host', { exact: true })).toBeNull();
  });

  it('renders a green ComfyUI status dot from healthy Ops despite disabled telemetry', async () => {
    const emptyWindow = {
      submitted: 0, completed: 0, failed: 0, cancelled: 0, timedOut: 0,
      successRate: null, durationP50Ms: null, durationP95Ms: null,
    };
    vi.mocked(api.services).mockResolvedValue({ azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] }, azureSpeech: { region: '', configured: false, hasKey: false }, comfyui: { baseUrl: 'http://comfy', configured: true }, comfyuiOps: { baseUrl: '', hasToken: false, configured: false } });
    vi.mocked(api.comfyuiStatus).mockResolvedValue({
      telemetry: { available: false, stale: false, sampledAt: null, data: null, error: 'telemetry_disabled' },
      service: {
        available: true, sampledAt: 1_788_176_800_000, version: 'v1', maintenance: false,
        native: { healthy: true, queue: {} },
      },
      jobs: { lifetime: emptyWindow, last24h: emptyWindow, last7d: emptyWindow, preflight: emptyWindow },
      queue: { running: [], pending: [] },
    });
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    const dot = await screen.findByRole('img', { name: /^ComfyUI: Ready/ });
    expect(dot.querySelector('[data-tone="ok"]')).toBeTruthy();
    expect(dot.textContent).toContain('Last checked');
    expect(screen.queryByRole('img', { name: /ComfyUI: Monitoring unavailable/ })).toBeNull();
  });

  it('keeps Self-host at full when a restored quick snapshot arrives or changes are made', async () => {
    render(
      <ApiKeyNameVisibilityProvider>
        <RuntimeProvider><Dashboard /></RuntimeProvider>
      </ApiKeyNameVisibilityProvider>,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Run preflight' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Run preflight' }));

    const dialog = await screen.findByRole('dialog', { name: 'Service preflight coverage' });
    const selfHost = within(dialog).getByRole('group', { name: 'Self-Host coverage' });
    const choices = within(selfHost).getAllByRole('button');
    expect(choices.map((choice) => choice.textContent)).toEqual(['quick', 'full']);
    const [quick, full] = choices;

    expect(quick.getAttribute('aria-pressed')).toBe('false');
    expect(full.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(quick);
    expect(quick.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(full);
    expect(full.getAttribute('aria-pressed')).toBe('true');

    await waitFor(() => expect(onPreflightSnapshot).toEqual(expect.any(Function)));
    await act(async () => {
      onPreflightSnapshot!(idleSnapshot());
    });

    expect(quick.getAttribute('aria-pressed')).toBe('false');
    expect(full.getAttribute('aria-pressed')).toBe('true');
  });

  it('includes configured Azure OpenAI in the Dashboard preflight coverage dialog', async () => {
    vi.mocked(api.providers).mockResolvedValueOnce([{
      id: 'azure',
      name: 'Azure OpenAI',
      configured: true,
      available: true,
      catalogModelCount: 2,
    }]);
    render(
      <ApiKeyNameVisibilityProvider>
        <RuntimeProvider><Dashboard /></RuntimeProvider>
      </ApiKeyNameVisibilityProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Run preflight' }));
    const dialog = await screen.findByRole('dialog', { name: 'Service preflight coverage' });
    expect(within(dialog).getByRole('group', { name: 'Azure coverage' })).toBeTruthy();
  });

  it('offers and submits coverage for every visible provider, including DeepSeek', async () => {
    vi.mocked(api.providers).mockResolvedValue([
      { id: 'self-host', name: 'Self-Host', configured: true, available: true },
      { id: 'openai-codex', name: 'OpenAI Codex', configured: false, available: false },
      { id: 'deepseek', name: 'DeepSeek', configured: true, available: true },
      { id: 'gemini', name: 'Gemini', configured: true, available: true },
      { id: 'azure', name: 'Azure', configured: true, available: true },
      { id: 'copilot', name: 'Copilot', configured: true, available: true },
    ]);
    const start = vi.spyOn(api, 'startPreflight').mockResolvedValue(idleSnapshot());
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    await screen.findByText('DeepSeek');
    fireEvent.click(screen.getByRole('button', { name: 'Run preflight' }));
    const dialog = screen.getByRole('dialog', { name: 'Service preflight coverage' });
    for (const name of ['Self-Host', 'OpenAI Codex', 'DeepSeek', 'Azure']) {
      expect(within(dialog).getByRole('group', { name: `${name} coverage` })).toBeTruthy();
    }
    expect(within(dialog).getByRole('group', { name: 'Copilot coverage' })).toBeTruthy();
    expect(within(dialog).getByRole('group', { name: 'Gemini coverage' })).toBeTruthy();
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'Self-Host coverage' })).getByRole('button', { name: 'quick' }));
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'DeepSeek coverage' })).getByRole('button', { name: 'full' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start preflight' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith({
      'self-host': 'quick', 'openai-codex': 'quick', deepseek: 'full', gemini: 'quick', azure: 'quick', copilot: 'quick',
    }));
  });

  it('blocks preflight rather than silently ignoring an unknown visible provider', async () => {
    vi.mocked(api.providers).mockResolvedValue([{ id: 'new-provider', name: 'New provider', configured: true, available: true }]);
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    await waitFor(() => expect(api.providers).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Run preflight' }));
    const dialog = screen.getByRole('dialog', { name: 'Service preflight coverage' });
    expect(await within(dialog).findByText(/unsupported.*new-provider/i)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Start preflight' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('creates only one key when Enter and repeated clicks happen before completion', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof api.createKey>>) => void;
    const create = vi.spyOn(api, 'createKey').mockReturnValue(new Promise(done => { resolve = done; }));
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'New Key' }));
    const input = screen.getByPlaceholderText('Key name');
    fireEvent.change(input, { target: { value: 'New key' } });
    const button = screen.getByRole('button', { name: /^Create$/ });
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.click(button); fireEvent.keyDown(input, { key: 'Enter' });
    expect(create).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: 'Creating…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { resolve({ key: 'hub-test-key' } as Awaited<ReturnType<typeof api.createKey>>); });
    expect(await screen.findByText('hub-test-key')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'I have copied the key' }).classList.contains(dashboardStyles.keyCreatedAction)).toBe(true);
    expect(screen.getByText(/Copy this key now/).classList.contains(dashboardStyles.keyCreatedNotice)).toBe(true);
  });

  it('retains permission drafts when discard is cancelled and discards only after confirmation', async () => {
    vi.mocked(api.listKeys).mockResolvedValue([{ id: 'key1', name: 'Test key', keyPrefix: 'hub-', createdAt: 1, lastUsedAt: null, enabled: true, providers: {}, capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': true } }]);
    vi.mocked(window.confirm).mockReturnValue(false);
    render(<ApiKeyNameVisibilityProvider><RuntimeProvider><Dashboard /></RuntimeProvider></ApiKeyNameVisibilityProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings · On' }));
    fireEvent.click(screen.getByRole('switch', { name: 'DeepSeek access' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect((screen.getByRole('switch', { name: 'DeepSeek access' }) as HTMLInputElement).checked).toBe(false);
    vi.mocked(window.confirm).mockReturnValue(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Settings · On' }));
    expect((screen.getByRole('switch', { name: 'DeepSeek access' }) as HTMLInputElement).checked).toBe(true);
  });

});
