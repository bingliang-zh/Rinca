// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ServiceCatalog } from './ServiceCatalog';
import { api } from '../api';

const initialConfig = {
  azure: {
    endpoint: 'https://foundry.example.test/openai/v1',
    configured: true,
    hasKey: true,
    imageModels: ['gpt-image-2.5-flare', 'gpt-image-2'],
    ttsModels: ['gpt-4o-mini-tts'],
  },
  azureSpeech: { region: 'eastus', configured: true, hasKey: true },
  breezeTts: { baseUrl: 'http://private-breeze:17860', configured: true },
  comfyui: { baseUrl: 'http://comfy.example.test:8188', configured: true },
  comfyuiOps: { baseUrl: 'http://ops.example.test:18191', configured: true, hasToken: true },
};

describe('Extra settings media catalogs', () => {
  it('shows every Extra provider in one alphabetically ordered tab body', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(Array.from(document.querySelectorAll('[data-extra-provider]')).map((el) => el.getAttribute('data-extra-provider'))).toEqual([
      'azure-foundry', 'azure-speech', 'breeze-tts', 'comfyui',
    ]);
    expect(screen.getByLabelText('Image model deployments')).toBeTruthy();
    expect(screen.getByLabelText('TTS model deployments')).toBeTruthy();
    expect(screen.getByLabelText('Ops agent base URL')).toBeTruthy();
  });

  it('shows unknown rather than claiming providers are unconfigured while loading', () => {
    vi.mocked(api.services).mockReturnValue(new Promise(() => {}));
    render(<ServiceCatalog />);
    expect(screen.getAllByText('Unknown')).toHaveLength(5);
    expect(screen.queryByText('Not configured')).toBeNull();
  });

  it('configures and pings Breeze independently on the TTS settings tab', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    const url = await screen.findByLabelText('Breeze TTS base URL');
    expect((url as HTMLInputElement).value).toBe(initialConfig.breezeTts.baseUrl);
    fireEvent.change(url, { target: { value: 'http://draft-breeze:17860' } });
    const card = screen.getByRole('heading', { name: 'Breeze TTS' }).closest('section')!;
    fireEvent.click(card.querySelector('button')!);
    await waitFor(() => expect(api.pingProvider).toHaveBeenCalledWith('breeze-tts', { breezeTtsBaseUrl: 'http://draft-breeze:17860' }));
    expect(api.saveServices).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith(expect.objectContaining({ breezeTtsBaseUrl: 'http://draft-breeze:17860' })));
  });

  it('declares a real model family for custom TTS deployment aliases', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    fireEvent.change(screen.getByLabelText('TTS model deployments'), { target: { value: 'custom-narrator' } });
    fireEvent.change(screen.getByLabelText('Model family for custom-narrator'), { target: { value: 'gpt-4o-mini-tts' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith(expect.objectContaining({
      ttsModels: ['custom-narrator'], ttsModelFamilies: { 'custom-narrator': 'gpt-4o-mini-tts' },
    })));
  });

  it('does not inherit model families from object prototype property names', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    fireEvent.change(screen.getByLabelText('TTS model deployments'), { target: { value: 'constructor, __proto__' } });
    expect((screen.getByLabelText('Model family for constructor') as HTMLSelectElement).value).toBe('unknown');
    expect((screen.getByLabelText('Model family for __proto__') as HTMLSelectElement).value).toBe('unknown');
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith(expect.objectContaining({
      ttsModels: ['constructor', '__proto__'],
    })));
  });

  beforeEach(() => {
    vi.spyOn(api, 'services').mockResolvedValue(initialConfig);
    vi.spyOn(api, 'saveServices').mockResolvedValue(initialConfig);
    vi.spyOn(api, 'pingProvider').mockResolvedValue({ results: [{
      provider: 'azure-foundry', target: 'azure', checkedAt: new Date().toISOString(), detail: 'Connected.',
      ok: true,
      status: 200,
      durationMs: 2,
    }] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows image and TTS models and applies both catalogs independently', async () => {
    render(<ServiceCatalog />);

    await screen.findByDisplayValue('https://foundry.example.test/openai/v1');
    expect((screen.getByLabelText(/Image model deployments/) as HTMLInputElement).value).toBe('gpt-image-2.5-flare, gpt-image-2');

    const ttsModels = await screen.findByLabelText(/TTS model deployments/);
    expect((ttsModels as HTMLInputElement).value).toBe('gpt-4o-mini-tts');
    fireEvent.change(ttsModels, { target: { value: 'gpt-4o-mini-tts, tts-next' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith({ ttsModels: ['gpt-4o-mini-tts', 'tts-next'] }));
    expect(screen.getByRole('heading', { name: 'ComfyUI' })).toBeTruthy();
  });

  it('labels Foundry as shared only by image and OpenAI-compatible TTS', async () => {
    render(<ServiceCatalog />);
    expect(await screen.findByText(/shared by image and OpenAI-compatible TTS/i)).toBeTruthy();
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect((screen.getByLabelText(/Foundry endpoint/i) as HTMLInputElement).value).toBe(initialConfig.azure.endpoint);
    expect(screen.getByLabelText('Foundry API key')).toBeTruthy();
  });

  it('exposes Azure AI Speech region and key as separate TTS settings', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect((await screen.findByLabelText('Azure AI Speech region') as HTMLInputElement).value).toBe('eastus');
    expect(screen.getByLabelText('Azure AI Speech key')).toBeTruthy();
    expect(screen.getByText(/separate from Azure OpenAI \/ Foundry/i)).toBeTruthy();
  });

  it('preserves the stored Ops token unless explicitly replaced or cleared', async () => {
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect((await screen.findByLabelText('Ops agent base URL') as HTMLInputElement).value).toBe('http://ops.example.test:18191');
    expect((screen.getByLabelText('Ops agent bearer token') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Ops agent base URL'), { target: { value: 'http://changed:18191' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith({ comfyuiOpsBaseUrl: 'http://changed:18191' }));
    expect(vi.mocked(api.saveServices).mock.calls[0][0]).not.toHaveProperty('comfyuiOpsToken');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).textContent).toBe('Apply'));
    fireEvent.change(screen.getByLabelText('Ops agent bearer token'), { target: { value: 'new-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(api.saveServices).toHaveBeenCalledWith(expect.objectContaining({ comfyuiOpsToken: 'new-token' })));
  });

  it('keeps empty stored TTS deployments clean and presents defaults only as placeholders', async () => {
    vi.spyOn(api, 'services').mockResolvedValue({
      ...initialConfig,
      azure: { ...initialConfig.azure, imageModels: [], ttsModels: [] },
    });
    render(<ServiceCatalog />);
    const ttsModels = await screen.findByLabelText(/TTS model deployments/);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect((ttsModels as HTMLInputElement).value).toBe('');
    expect((ttsModels as HTMLInputElement).placeholder).toBe('gpt-4o-mini-tts, tts-1, tts-1-hd');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps empty stored image deployments without submitting fallback values', async () => {
    vi.spyOn(api, 'services').mockResolvedValue({
      ...initialConfig,
      azure: { ...initialConfig.azure, imageModels: [] },
    });
    render(<ServiceCatalog />);

    const imageModels = await screen.findByLabelText(/Image model deployments/);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    expect((imageModels as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('retains failed saves and removes reverted fields from the sparse patch', async () => {
    vi.mocked(api.saveServices).mockRejectedValueOnce(new Error('Save failed'));
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    const input = screen.getByLabelText('Breeze TTS base URL');
    fireEvent.change(input, { target: { value: 'http://changed:7860' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await screen.findByText('Save failed');
    expect((input as HTMLInputElement).value).toBe('http://changed:7860');
    fireEvent.change(input, { target: { value: initialConfig.breezeTts.baseUrl } });
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('acknowledges submitted fields without dropping edits made during saving', async () => {
    let resolve!: (value: typeof initialConfig) => void;
    vi.mocked(api.saveServices).mockReturnValue(new Promise(done => { resolve = done; }));
    render(<ServiceCatalog />);
    await screen.findByDisplayValue(initialConfig.azure.endpoint);
    const input = screen.getByLabelText('Breeze TTS base URL');
    fireEvent.change(input, { target: { value: 'http://submitted:7860' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    fireEvent.change(input, { target: { value: 'http://newer:7860' } });
    resolve({ ...initialConfig, breezeTts: { baseUrl: 'http://submitted:7860', configured: true } });
    await screen.findByText('Applied');
    expect((input as HTMLInputElement).value).toBe('http://newer:7860');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.saveServices).toHaveBeenCalledWith({ breezeTtsBaseUrl: 'http://submitted:7860' });
  });

});
