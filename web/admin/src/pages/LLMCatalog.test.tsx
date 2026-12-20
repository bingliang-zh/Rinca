// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLMCatalog } from './LLMCatalog';
import { ApiKeyNameVisibilityProvider } from '../apiKeyNameVisibility';
import pingStyles from '../components/ProviderPingResults.module.css';
import selfHostStyles from '../components/SelfHostSettings.module.css';
import { api, type ProviderInfo, type SelfHostEndpointInfo } from '../api';
import { writeProviderDiagnosticsCache } from '../providerCache';

let endpoint: SelfHostEndpointInfo;
let discoveryState: 'unchecked' | 'ready' | 'empty' | 'offline';
function providers(): ProviderInfo[] {
  const available = discoveryState === 'ready' && endpoint.enabled;
  return [{ id: 'self-host', name: 'Self-host', configured: true, available,
    catalogModelCount: available ? 1 : 0,
    models: available ? [{ id: 'deepseek-test', supportedEndpoints: ['/chat/completions'] }] : [],
    endpoints: [{ ...endpoint, available, configured: true, discoveryState, lastCheckedAt: new Date().toISOString() }],
  }];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

beforeEach(() => {
  sessionStorage.clear();
  discoveryState = 'unchecked';
  endpoint = { id: 'spark2', name: 'DeepSeek on Spark2', baseUrl: 'http://spark2.test/v1', enabled: true, hasApiKey: false, createdAt: 1, updatedAt: 1 };
  vi.spyOn(api, 'providers').mockImplementation(async () => providers());
  vi.spyOn(api, 'selfHostEndpoints').mockImplementation(async () => providers()[0].endpoints!);
  vi.spyOn(api, 'pingProviders').mockImplementation(async () => { discoveryState = 'ready'; return { results: [] }; });
  vi.spyOn(api, 'services').mockResolvedValue({ azureLlm: { endpoint: 'https://llm.test', configured: true, hasKey: true }, deepseek: { configured: true, hasKey: true } } as any);
  vi.spyOn(api, 'listKeys').mockResolvedValue([]);
  vi.spyOn(api, 'openAiCodexLoginStatus').mockRejectedValue(new Error('not configured'));
  vi.spyOn(api, 'daily').mockRejectedValue(new Error('unused'));
  vi.spyOn(api, 'stats').mockRejectedValue(new Error('unused'));
  vi.spyOn(api, 'models').mockResolvedValue({ models: [], providerModels: [] });
  vi.spyOn(api, 'recent').mockRejectedValue(new Error('unused'));
  vi.spyOn(api, 'perf').mockRejectedValue(new Error('unused'));
  vi.spyOn(api, 'pingSavedSelfHostEndpoint').mockImplementation(async () => {
    discoveryState = 'ready';
    return { provider: 'self-host', target: endpoint.name, ok: true, detail: 'Connected without inference.', checkedAt: new Date().toISOString(), durationMs: 1 };
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
async function open() {
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Self-Host settings' }));
  const dialog = screen.getByRole('dialog');
  await within(dialog).findByText(endpoint.name);
  return dialog;
}
it('updates parent models after an endpoint Ping and never uses Detect or Verify', async () => {
  const detect = vi.spyOn(api, 'detectSavedSelfHostEndpoint');
  const dialog = await open();
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Ping' }));
  await screen.findByText('Models · 1');
  expect(api.pingSavedSelfHostEndpoint).toHaveBeenCalledWith('spark2');
  expect(detect).not.toHaveBeenCalled();
  expect(within(dialog).getByRole('img', { name: 'Ping succeeded' })).toBeTruthy();
});

it('allows only one global Ping request at a time and labels Azure correctly', async () => {
  const pending = deferred<Awaited<ReturnType<typeof api.pingProviders>>>();
  vi.mocked(api.pingProviders).mockReturnValue(pending.promise);
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  const button = screen.getByRole('button', { name: 'Ping' });
  fireEvent.click(button); fireEvent.click(button);
  expect(api.pingProviders).toHaveBeenCalledTimes(1);
  expect(api.pingProviders).toHaveBeenCalledWith('llm');
  pending.resolve({ results: [{ provider: 'azure', target: 'azure', ok: true, detail: 'Catalog reachable.', durationMs: 3, checkedAt: new Date().toISOString() }] });
  const success = await screen.findByRole('img', { name: 'Ping succeeded' });
  expect(within(success.closest(`.${pingStyles.row}`)! as HTMLElement).getByText('Azure')).toBeTruthy();
});

it('allows only one endpoint Ping request at a time and renders its target', async () => {
  const pending = deferred<Awaited<ReturnType<typeof api.pingSavedSelfHostEndpoint>>>();
  vi.mocked(api.pingSavedSelfHostEndpoint).mockReturnValue(pending.promise);
  const dialog = await open();
  const button = await within(dialog).findByRole('button', { name: 'Ping' });
  fireEvent.click(button); fireEvent.click(button);
  expect(api.pingSavedSelfHostEndpoint).toHaveBeenCalledTimes(1);
  pending.resolve({ provider: 'self-host', target: endpoint.name, ok: true, detail: 'Connected.', durationMs: 3, checkedAt: new Date().toISOString() });
  await within(dialog).findByRole('img', { name: 'Ping succeeded' });
});

it('treats managed endpoint settings as enabled by default', async () => {
  endpoint.enabled = false;
  vi.spyOn(api, 'updateSelfHostEndpoint').mockImplementation(async (_id, body) => {
    endpoint = { ...endpoint, enabled: body.enabled! }; discoveryState = 'ready'; return endpoint;
  });
  const manager = await open();
  fireEvent.click(within(manager).getByRole('button', { name: 'Settings' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Updated name' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(screen.queryAllByText('No models detected').find((el) => el.closest('[data-provider-id="self-host"]')) ?? null).toBeNull());
  expect(api.updateSelfHostEndpoint).toHaveBeenCalledWith('spark2', expect.objectContaining({ enabled: true }));
});

it('keeps endpoint settings focused on connection fields', async () => {
  const manager = await open();
  expect(manager.querySelector(`.${selfHostStyles.manager}`)).toBeTruthy();
  fireEvent.click(within(manager).getByRole('button', { name: 'Settings' }));
  const dialog = screen.getByRole('dialog');

  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  expect(within(dialog).queryByText('Include this endpoint in discovery and request routing.')).toBeNull();
  expect(within(dialog).getByDisplayValue('DeepSeek on Spark2')).toBeTruthy();
  expect(within(dialog).getByDisplayValue('http://spark2.test/v1')).toBeTruthy();
  expect(within(dialog).getByText(/API key.*\(optional\)/)).toBeTruthy();
});

it('opens cached endpoint settings without showing a loading placeholder', async () => {
  writeProviderDiagnosticsCache(providers());
  const liveRefresh = deferred<ProviderInfo[]>();
  vi.mocked(api.providers).mockImplementation(() => liveRefresh.promise);

  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Self-Host settings' }));

  const manager = screen.getByRole('dialog');
  expect(within(manager).queryByText('Loading endpoints…')).toBeNull();
  expect(within(manager).getByText('DeepSeek on Spark2')).toBeTruthy();

  fireEvent.click(within(manager).getByRole('button', { name: 'Settings' }));
  expect(screen.getByRole('dialog', { name: 'Self-host endpoint settings' })).toBeTruthy();
  liveRefresh.resolve(providers());
});

it('does not claim an empty endpoint list while the first read is pending', async () => {
  const cachedProvider = { ...providers()[0], endpoints: undefined };
  writeProviderDiagnosticsCache([cachedProvider]);
  vi.mocked(api.providers).mockImplementation(() => new Promise<ProviderInfo[]>(() => {}));
  const endpointList = deferred<SelfHostEndpointInfo[]>();
  vi.spyOn(api, 'selfHostEndpoints').mockImplementation(() => endpointList.promise);

  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Self-Host settings' }));

  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.queryByText('No self-host endpoints configured.')).toBeNull();
  expect(screen.queryByText('Loading endpoints…')).toBeNull();

  endpointList.resolve([endpoint]);
  const manager = await screen.findByRole('dialog');
  expect(within(manager).queryByText('Loading endpoints…')).toBeNull();
  expect(within(manager).getByText('DeepSeek on Spark2')).toBeTruthy();
});

it('renders explicit Empty and Offline discovery states', async () => {
  discoveryState = 'empty';
  const emptyDialog = await open();
  expect(within(emptyDialog).getByText('Empty')).toBeTruthy();
  fireEvent.click(within(emptyDialog).getByRole('button', { name: 'Close' }));
  cleanup();

  discoveryState = 'offline';
  const offlineDialog = await open();
  expect(within(offlineDialog).getByText('Offline')).toBeTruthy();
});

it('shows and edits the DeepSeek API key in place, clearing it with an empty value', async () => {
  vi.mocked(api.providers).mockResolvedValue([{ id: 'deepseek', name: 'DeepSeek official', configured: true, available: false }]);
  vi.mocked(api.services).mockResolvedValue({ deepseek: { apiKey: 'stored-secret', configured: true, hasKey: true } } as any);
  const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ deepseek: { apiKey: 'new-secret', configured: true, hasKey: true } } as any);
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open DeepSeek settings' }));
  const dialog = screen.getByRole('dialog');
  const input = await within(dialog).findByLabelText('DeepSeek API key');
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  expect((input as HTMLInputElement).value).toBe('stored-secret');
  expect((input as HTMLInputElement).type).toBe('password');
  fireEvent.change(input, { target: { value: 'new-secret' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ deepseekApiKey: 'new-secret' }));
  const clearedInput = within(dialog).getByLabelText('DeepSeek API key') as HTMLInputElement;
  await waitFor(() => expect(clearedInput.value).toBe('new-secret'));
  fireEvent.change(clearedInput, { target: { value: '' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ deepseekApiKey: '' }));
});

it('submits pending Azure endpoint and cleared-key edits together', async () => {
  vi.mocked(api.providers).mockResolvedValue([{ id: 'azure', name: 'Azure', configured: true, available: true }]);
  vi.mocked(api.services).mockResolvedValue({ azureLlm: { endpoint: 'https://old.test', apiKey: 'stored-key', configured: true, hasKey: true } } as any);
  const save = vi.spyOn(api, 'saveServices').mockResolvedValue({
    azureLlm: { endpoint: 'https://new.test', apiKey: '', configured: false, hasKey: false },
  } as any);
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Azure settings' }));
  const dialog = screen.getByRole('dialog');
  const input = await within(dialog).findByLabelText('Azure endpoint');
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: 'https://new.test' } });
  fireEvent.change(within(dialog).getByLabelText('Azure API key'), { target: { value: '' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ azureLlmEndpoint: 'https://new.test', azureLlmKey: '' }));
});

it('edits the Azure model array independently of its endpoint and secret', async () => {
  vi.mocked(api.providers).mockResolvedValue([{ id: 'azure', name: 'Azure', configured: true, available: true }]);
  vi.mocked(api.services).mockResolvedValue({ azureLlm: {
    endpoint: 'https://llm.test', configured: true, hasKey: true, models: ['first'],
  } } as any);
  const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ azureLlm: {
    endpoint: 'https://llm.test', configured: true, hasKey: true, models: ['second', 'first'],
  } } as any);
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Azure settings' }));
  const dialog = screen.getByRole('dialog');
  const models = await within(dialog).findByLabelText('Azure models');
  await waitFor(() => expect((models as HTMLInputElement).value).toBe('first'));
  fireEvent.change(models, { target: { value: 'second, first, second' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ azureLlmModels: ['second', 'first'] }));
});

it('preserves connection edits made while a save is in flight', async () => {
  vi.mocked(api.providers).mockResolvedValue([{ id: 'azure', name: 'Azure', configured: true, available: true }]);
  const nextConfig = {
    azureLlm: { endpoint: 'https://submitted.test', configured: true, hasKey: true },
  } as any;
  let resolveSave!: (value: Awaited<ReturnType<typeof api.saveServices>>) => void;
  const save = vi.spyOn(api, 'saveServices').mockReturnValue(new Promise(done => { resolveSave = done; }));
  render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Azure settings' }));
  const dialog = screen.getByRole('dialog');
  const input = await within(dialog).findByLabelText('Azure endpoint');
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: 'https://submitted.test' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  fireEvent.change(input, { target: { value: 'https://newer.test' } });
  await act(async () => { resolveSave(nextConfig); });
  await waitFor(() => expect((input as HTMLInputElement).value).toBe('https://newer.test'));
  expect(save).toHaveBeenCalledWith({ azureLlmEndpoint: 'https://submitted.test' });
  expect((within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false);
});

describe('default LLM model combobox', () => {
  function catalog() {
    return [{ id: 'self-host', name: 'Self-Host', configured: true, available: true, catalogModelCount: 2,
      models: [{ id: 'gemma-3', supportedEndpoints: ['/chat/completions'] }, { id: 'shared-model', supportedEndpoints: ['/chat/completions'] }] },
    ] as ProviderInfo[];
  }
  function datalistValues() {
    return [...document.querySelectorAll('#default-llm-model-options option')].map((option) => (option as HTMLOptionElement).value);
  }

  it('suggests catalog models and saves a picked or typed value', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: 'gemma-3' } as any);
    const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ defaultLlmModel: 'shared-model' } as any);
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('gemma-3'));
    expect(datalistValues()).toEqual(['gemma-3', 'shared-model']);
    fireEvent.change(input, { target: { value: 'shared-model' } });
    fireEvent.click(screen.getByRole('button', { name: "Apply" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultLlmModel: 'shared-model' }));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('shared-model'));
  });

  it('accepts a free-typed id outside the current catalog', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: '' } as any);
    const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ defaultLlmModel: 'brand-new-model' } as any);
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    fireEvent.change(input, { target: { value: 'brand-new-model' } });
    fireEvent.click(screen.getByRole('button', { name: "Apply" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultLlmModel: 'brand-new-model' }));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('brand-new-model'));
  });

  it('keeps a saved default outside the catalog suggested', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: 'retired-model' } as any);
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('retired-model'));
    expect(datalistValues()).toContain('retired-model');
  });

  it('clears the default by emptying the field', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: 'gemma-3' } as any);
    const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ defaultLlmModel: '' } as any);
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('gemma-3'));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: "Apply" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultLlmModel: '' }));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
  });

  it('trims whitespace before comparing and saving', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: 'gemma-3' } as any);
    const save = vi.spyOn(api, 'saveServices').mockResolvedValue({ defaultLlmModel: 'gemma-3' } as any);
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    const apply = screen.getByRole('button', { name: "Apply" }) as HTMLButtonElement;
    await waitFor(() => expect((input as HTMLInputElement).value).toBe('gemma-3'));
    fireEvent.change(input, { target: { value: ' gemma-3 ' } });
    expect(apply.disabled).toBe(true);
    fireEvent.change(input, { target: { value: ' gemma-4 ' } });
    expect(apply.disabled).toBe(false);
    fireEvent.click(apply);
    await waitFor(() => expect(save).toHaveBeenCalledWith({ defaultLlmModel: 'gemma-4' }));
  });

  it('surfaces a rejected default from the server', async () => {
    vi.mocked(api.providers).mockResolvedValue(catalog());
    vi.mocked(api.services).mockResolvedValue({ defaultLlmModel: '' } as any);
    vi.spyOn(api, 'saveServices').mockRejectedValue(new Error('400 {"error":"defaultLlmModel must not be the reserved selector \"default\""}'));
    render(<ApiKeyNameVisibilityProvider><LLMCatalog /></ApiKeyNameVisibilityProvider>);
    const input = await screen.findByLabelText('Default LLM model');
    fireEvent.change(input, { target: { value: 'default' } });
    fireEvent.click(screen.getByRole('button', { name: "Apply" }));
    await screen.findByText(/reserved selector/);
  });
});
