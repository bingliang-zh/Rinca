import styles from './SpeechPage.module.css';
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { LangProvider } from './i18n/i18n';
import { SpeechPage } from './SpeechPage';
import * as api from './api';
import * as config from './config';
import * as history from './ttsHistory';

vi.mock('./ttsHistory', () => ({
  cacheTtsGeneration: vi.fn(),
  listTtsHistory: vi.fn(),
  getTtsHistoryAudio: vi.fn(),
  deleteTtsHistoryEntry: vi.fn(),
}));

function RouterTestControls() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="current-path">{pathname}</output>
      <button type="button" aria-label="history-back" onClick={() => navigate(-1)} />
      <button type="button" aria-label="history-forward" onClick={() => navigate(1)} />
    </>
  );
}

const appConfig: config.AppConfig = {
  chat: { models: [], defaultModel: '', modelEndpoints: {}, modelDispatch: {}, modelLabels: {} },
  image: { models: ['gpt-image-2'], defaultModel: 'gpt-image-2' },
  tts: {
    models: ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'],
    defaultModel: 'gpt-4o-mini-tts',
  },
  azureSpeech: {
    enabled: true,
    speechPath: '/api/tts/azure-speech',
  },
};

describe('SpeechPage', () => {
  it.each(['foundry', 'azure-speech', 'breeze'] as const)('plays generated %s PCM as WAV while caching the native blob', async (engine) => {
    vi.spyOn(config, 'useConfig').mockReturnValue({ ...appConfig, breezeTts: { enabled: true, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' } });
    const native = new Blob([new Uint8Array([1, 0, 2, 0])], { type: 'audio/pcm' });
    vi.spyOn(api, 'generateSpeech').mockResolvedValue(native);
    vi.spyOn(api, 'generateAzureSpeech').mockResolvedValue(native);
    vi.spyOn(api, 'generateBreezeSpeech').mockResolvedValue(native);
    const createUrl = vi.fn((_blob: Blob) => 'blob:pcm-preview');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    localStorage.setItem('ai-proxy-hub.speech.form', JSON.stringify({
      engine, model: 'gpt-4o-mini-tts', response_format: 'pcm', azure_output_format: 'pcm',
    }));
    renderPage();
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'PCM test.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Download' }).getAttribute('download')).toMatch(/\.wav$/));
    expect(createUrl.mock.calls[0][0]).toMatchObject({ type: 'audio/wav', size: 48 });
    expect(history.cacheTtsGeneration).toHaveBeenLastCalledWith('user-key', null, native);
  });

  it.each(['foundry', 'azure-speech', 'breeze'] as const)('wraps resumed %s PCM without another synthesis', async (engine) => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    const synthesize = vi.spyOn(api, 'generateSpeech');
    vi.mocked(history.getTtsHistoryAudio).mockResolvedValue(new Blob([new Uint8Array([1, 0])], { type: 'audio/pcm' }));
    const createUrl = vi.fn((_blob: Blob) => 'blob:resumed-pcm');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    renderPage('/tts', { ttsReloadEntry: {
      id: 'pcm-history', engine, model: 'gpt-4o-mini-tts', voice: engine === 'breeze' ? 'S0' : 'alloy',
      input: 'Saved PCM.', outputFormat: 'pcm', parameters: {},
    } });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Download' }).getAttribute('download')).toMatch(/\.wav$/));
    expect(createUrl.mock.calls[0][0]).toMatchObject({ type: 'audio/wav', size: 46 });
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('uses native Breeze controls with Text above the shared instruction field and header counters', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue({ ...appConfig, breezeTts: { enabled: true, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' } });
    const generate = vi.spyOn(api, 'generateBreezeSpeech').mockResolvedValue(new Blob([new Uint8Array([1, 0, 2, 0])], { type: 'audio/pcm' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:breeze' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    renderPage();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Breeze TTS 2' }));
    const instruction = screen.getByLabelText('Voice design instruction');
    const text = screen.getByLabelText('Text');
    expect(text.compareDocumentPosition(instruction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector(`.${styles['tts-text-inputs--with-instructions']}`)).toBeTruthy();
    for (const field of [text, instruction]) {
      const label = field.closest(`.${styles['tts-input-field']}`)!;
      expect(label.querySelector(`.${styles['tts-input-header']} small`)).toBeTruthy();
      expect(label.querySelector(':scope > small')).toBeNull();
    }
    expect(screen.getByRole('button', { name: 'Breeze TTS 2 info' })).toBeTruthy();
    expect(document.querySelectorAll(`.${styles['tts-params']} > .${styles['tts-row']}`)).toHaveLength(1);
    expect(screen.queryByLabelText('Voice')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Speech model' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    expect(screen.queryByLabelText('Speed')).toBeNull();
    expect(screen.queryByLabelText('Voice instructions')).toBeNull();
    expect(screen.queryByLabelText('Locale')).toBeNull();
    fireEvent.change(instruction, { target: { value: 'A warm narrator.' } });
    fireEvent.change(text, { target: { value: 'Hello Breeze.' } });
    fireEvent.change(screen.getByLabelText('CFG scale'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(generate).toHaveBeenCalledWith('user-key', { text: 'Hello Breeze.', instruction: 'A warm narrator.', cfg_scale: 3, seed: 7 }, expect.any(Function), expect.any(AbortSignal)));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Download' }).getAttribute('download')).toMatch(/\.wav$/));
  });

  it.each([
    ['en', 'Speech engine', 'Breeze TTS 2 info', 'Speech model', 'Speaker tag', 'Output format'],
    ['zh', '\u8bed\u97f3\u5f15\u64ce', 'Breeze TTS 2 \u8bf4\u660e', '\u8bed\u97f3\u6a21\u578b', '\u8bf4\u8bdd\u4eba\u6807\u7b7e', '\u8f93\u51fa\u683c\u5f0f'],
  ])('puts fixed Breeze facts in one engine-row tooltip only in %s', async (lang, engineLabel, helpLabel, modelLabel, speakerLabel, formatLabel) => {
    localStorage.setItem('ai-proxy-hub.app.lang', lang);
    vi.spyOn(config, 'useConfig').mockReturnValue({ ...appConfig, breezeTts: { enabled: true, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' } });
    renderPage();
    expect(screen.queryByRole('button', { name: helpLabel })).toBeNull();
    const engine = screen.getByRole('combobox', { name: engineLabel });
    fireEvent.mouseDown(engine);
    fireEvent.click(await screen.findByRole('option', { name: 'Breeze TTS 2' }));
    const help = screen.getByRole('button', { name: helpLabel });
    expect(help.closest(`.${styles['tts-row']}`)).toBe(engine.closest(`.${styles['tts-row']}`));
    expect(help.closest(`.${styles['tts-ctl']}`)?.lastElementChild?.contains(help)).toBe(true);
    const tooltip = document.getElementById(help.getAttribute('aria-describedby')!)!;
    expect(tooltip.getAttribute('role')).toBe('tooltip');
    for (const value of [modelLabel, speakerLabel, formatLabel, 'BreezeBlue/Breeze-TTS-2', 'S0', 'PCM · 24 kHz · s16le']) {
      expect(tooltip.textContent).toContain(value);
    }
    expect(document.querySelectorAll(`.${styles['tts-params']} > .${styles['tts-row']}`)).toHaveLength(1);
    expect(within(engine.closest(`.${styles['tts-row']}`)!).getAllByRole('button')).toHaveLength(1);
    fireEvent.focus(help);
    for (const nextEngine of ['Azure AI Speech', 'Azure OpenAI / Foundry']) {
      fireEvent.mouseDown(engine);
      fireEvent.click(await screen.findByRole('option', { name: nextEngine }));
      expect(screen.queryByRole('button', { name: helpLabel })).toBeNull();
      expect(document.getElementById(tooltip.id)).toBeNull();
    }
  });

  it('reuses the instruction area for Foundry without mixing engine-specific drafts or hidden parameters', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue({ ...appConfig, breezeTts: { enabled: true, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' } });
    const generate = vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['audio'], { type: 'audio/mpeg' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:foundry' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    renderPage();
    const instruction = screen.getByLabelText('Voice instructions');
    expect(screen.getByLabelText('Text').compareDocumentPosition(instruction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(instruction.closest(`.${styles['tts-text-inputs--with-instructions']}`)).toBeTruthy();
    fireEvent.change(instruction, { target: { value: 'Foundry direction.' } });
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    expect(screen.getAllByLabelText('Voice instructions')).toHaveLength(1);
    expect(instruction.closest(`.${styles['tts-advanced']}`)).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Breeze TTS 2' }));
    expect((screen.getByLabelText('Voice design instruction') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Voice design instruction'), { target: { value: 'Breeze direction.' } });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Azure OpenAI / Foundry' }));
    expect((screen.getByLabelText('Voice instructions') as HTMLTextAreaElement).value).toBe('Foundry direction.');
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Hello Foundry.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(generate).toHaveBeenLastCalledWith('user-key', expect.objectContaining({ instructions: 'Foundry direction.' }), expect.any(Function), expect.any(AbortSignal)));
    await screen.findByRole('link', { name: 'Download' });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech model' }));
    fireEvent.click(await screen.findByRole('option', { name: 'tts-1' }));
    expect(screen.queryByLabelText('Voice instructions')).toBeNull();
    expect(document.querySelector(`.${styles['tts-text-inputs--with-instructions']}`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    expect(generate.mock.calls[1][1]).not.toHaveProperty('instructions');
    expect(generate.mock.calls[1][1]).not.toHaveProperty('instruction');
  });

  it.each([
    ['en', 'Text', 'Voice instructions', '27 / 4096 characters'],
    ['zh', '\u6587\u672c', '\u8bed\u97f3\u6307\u4ee4', '27 / 4096 \u4e2a\u5b57\u7b26'],
  ])('keeps counters on the title row in %s', (lang, textLabel, instructionLabel, count) => {
    localStorage.setItem('ai-proxy-hub.app.lang', lang);
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    renderPage();
    const input = screen.getByLabelText(textLabel);
    fireEvent.change(input, { target: { value: 'a'.repeat(27) } });
    const header = input.closest(`.${styles['tts-input-field']}`)!.querySelector(`.${styles['tts-input-header']}`)!;
    expect(header.querySelector('span')!.textContent).toBe(textLabel);
    expect(header.querySelector('small')!.textContent).toBe(count);
    expect(screen.getByLabelText(instructionLabel).closest(`.${styles['tts-input-field']}`)!.querySelector(`.${styles['tts-input-header']} small`)).toBeTruthy();
  });

  it('resumes Breeze instruction and parameters without another synthesis and respects unavailable config', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue({ ...appConfig, breezeTts: { enabled: false, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' } });
    const synthesize = vi.spyOn(api, 'generateBreezeSpeech');
    vi.mocked(history.getTtsHistoryAudio).mockResolvedValue(new Blob([new Uint8Array([1, 0, 2, 0])], { type: 'audio/pcm' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:breeze-history' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    renderPage('/tts', { ttsReloadEntry: { id: 'breeze-resume', engine: 'breeze', model: 'BreezeBlue/Breeze-TTS-2', input: 'Saved Breeze text.', voice: 'S0', outputFormat: 'pcm', parameters: { instruction: 'Saved direction.', cfg_scale: 2, seed: 99 } } });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Download' }).getAttribute('download')).toMatch(/\.wav$/));
    expect((screen.getByLabelText('Voice design instruction') as HTMLTextAreaElement).value).toBe('Saved direction.');
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('Saved Breeze text.');
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    expect((screen.getByLabelText('CFG scale') as HTMLInputElement).value).toBe('2');
    expect((screen.getByLabelText('Seed') as HTMLInputElement).value).toBe('99');
    expect((screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement).disabled).toBe(true);
    expect(synthesize).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
    expect((screen.getByLabelText('CFG scale') as HTMLInputElement).value).toBe('4');
    expect((screen.getByLabelText('Seed') as HTMLInputElement).value).toBe('42');
  });

  it('does not restore late history audio after New resets the workspace', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    const createUrl = vi.fn(() => 'blob:late');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    let finish!: (blob: Blob) => void;
    vi.mocked(history.getTtsHistoryAudio).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderPage('/tts', { ttsReloadEntry: { id: 'late', engine: 'foundry', model: 'tts-1', input: 'Saved text', voice: 'alloy', outputFormat: 'mp3', parameters: {} } });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    finish(new Blob(['audio'], { type: 'audio/mpeg' }));
    await waitFor(() => expect(screen.queryByLabelText('Generated audio')).toBeNull());
    expect(createUrl).not.toHaveBeenCalled();
  });
  const objectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.mocked(history.listTtsHistory).mockReset();
    vi.mocked(history.getTtsHistoryAudio).mockReset();
    vi.mocked(history.deleteTtsHistoryEntry).mockReset();
    if (objectUrlDescriptor) Object.defineProperty(URL, 'createObjectURL', objectUrlDescriptor);
    else Reflect.deleteProperty(URL, 'createObjectURL');
    if (revokeUrlDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeUrlDescriptor);
    else Reflect.deleteProperty(URL, 'revokeObjectURL');
  });

  function renderPage(path = '/tts', state?: unknown) {
    return render(
      <MemoryRouter initialEntries={[{ pathname: path, state }]}>
        <LangProvider><SpeechPage token="user-key" /></LangProvider>
      </MemoryRouter>,
    );
  }

  function renderNavigablePage(path = '/tts') {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <LangProvider>
          <SpeechPage token="user-key" />
          <RouterTestControls />
        </LangProvider>
      </MemoryRouter>,
    );
  }

  it('uses the TTS workbench, keeps advanced fields collapsed, and generates audio', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['audio'], { type: 'audio/mpeg' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:generated-speech' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });

    renderPage();

    const inactivePlayer = screen.getByLabelText('Generated speech audio player') as HTMLAudioElement;
    expect(inactivePlayer.hasAttribute('src')).toBe(false);
    expect(inactivePlayer.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('Generate speech to preview it here.')).toBeNull();
    expect(screen.queryByLabelText('Transcript')).toBeNull();
    expect(screen.getByLabelText('Text')).toBeTruthy();
    expect(screen.getByLabelText('Voice')).toBeTruthy();
    expect(screen.queryByLabelText('Speed')).toBeNull();
    expect(screen.getByLabelText('Voice instructions')).toBeTruthy();
    expect(screen.queryByText('gpt-image-2')).toBeNull();
    expect(screen.getByText('gpt-4o-mini-tts')).toBeTruthy();

    const moreToggle = screen.getByRole('button', { name: 'More parameters' });
    expect(moreToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(moreToggle);
    expect(moreToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('Speed')).toBeTruthy();
    expect(screen.getByLabelText('Voice instructions')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '1.75' } });
    fireEvent.change(screen.getByLabelText('Voice instructions'), { target: { value: 'Warm and clear.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
    expect((screen.getByLabelText('Speed') as HTMLInputElement).value).toBe('1');
    expect((screen.getByLabelText('Voice instructions') as HTMLTextAreaElement).value).toBe('Warm and clear.');
    fireEvent.click(screen.getByRole('button', { name: 'Fewer parameters' }));
    expect(moreToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Speed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));

    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Hello there.' } });
    fireEvent.change(screen.getByLabelText('Voice'), { target: { value: 'coral' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(api.generateSpeech).toHaveBeenCalledWith('user-key', {
      model: 'gpt-4o-mini-tts',
      input: 'Hello there.',
      voice: 'coral',
      instructions: 'Warm and clear.',
      speed: 1,
      response_format: 'mp3',
    }, expect.any(Function), expect.any(AbortSignal)));
    await waitFor(() => expect((screen.getByLabelText('Generated speech audio player') as HTMLAudioElement)
      .getAttribute('src')).toBe('blob:generated-speech'));
    expect(screen.getByLabelText('Transcript').textContent).toBe('Hello there.');
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Edited afterward.' } });
    expect(screen.getByLabelText('Transcript').textContent).toBe('Hello there.');
    fireEvent.change(screen.getByLabelText('Voice'), { target: { value: 'nova' } });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Azure AI Speech' }));
    expect(document.querySelector(`.${styles['tts-result']} code`)!.textContent).toBe('gpt-4o-mini-tts · coral · mp3');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Azure OpenAI / Foundry' }));
    expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('blob:generated-speech');
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect(screen.queryByLabelText('Transcript')).toBeNull();
    expect((screen.getByLabelText('Generated speech audio player') as HTMLAudioElement).hasAttribute('src')).toBe(false);
    expect(screen.getByRole('button', { name: 'New' })).toBeTruthy();
    expect(document.querySelector(`.${styles['tts-workbench']}`)).toBeTruthy();
    expect(screen.queryByText('Your audio')).toBeNull();
    expect(screen.queryByText('Audio tools')).toBeNull();
    expect(screen.queryByText('Text to speech')).toBeNull();
    const form = document.querySelector(`.${styles['tts-workspace']}`)!;
    const rows = [...form.querySelectorAll(`.${styles['tts-params']} > .${styles['tts-row']} .${styles['tts-label']}`)];
    expect(rows.map((row) => row.textContent)).toEqual([
      'Speech engine', 'Speech model', 'Voice', 'Output format',
    ]);
    expect(form.querySelectorAll(`.${styles['tts-params']} > .${styles['tts-row']} .${styles['tts-ctl']}`)).toHaveLength(4);
  });

  it('limits voice suggestions and hides unsupported instructions on Azure tts-1 models', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);

    renderPage();
    const modelSelect = screen.getByRole('combobox', { name: 'Speech model' });
    fireEvent.mouseDown(modelSelect);
    fireEvent.click(await screen.findByRole('option', { name: 'tts-1' }));

    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    await waitFor(() => expect(screen.queryByLabelText('Voice instructions')).toBeNull());
    expect(document.querySelectorAll('#tts-voice-presets option')).toHaveLength(6);
    expect((screen.getByLabelText('Voice') as HTMLInputElement).value).toBe('alloy');
    expect(screen.getByLabelText('Speed')).toBeTruthy();
  });

  it('uses the multilingual Xiaoxiao default and manual Azure voice input without catalog requests', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(api, 'generateAzureSpeech').mockResolvedValue(new Blob(['azure-audio'], { type: 'audio/mpeg' }));
    const foundryRequest = vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['foundry-audio']));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:azure-speech' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });

    renderPage();
    const engine = screen.getByRole('combobox', { name: 'Speech engine' });
    fireEvent.mouseDown(engine);
    fireEvent.click(await screen.findByRole('option', { name: 'Azure AI Speech' }));

    const voiceInput = screen.getByLabelText('Voice') as HTMLInputElement;
    expect(voiceInput.value).toBe('zh-CN-XiaoxiaoMultilingualNeural');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('#azure-speech-voices')).toBeNull();
    expect(screen.getByRole('link', { name: 'Browse Microsoft Voice Gallery' }).getAttribute('href'))
      .toBe('https://speech.microsoft.com/portal/voicegallery');
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: '\u4f60\u597d\uff0c\u4e16\u754c\u3002' } });
    fireEvent.change(screen.getByLabelText('Speaking style'), { target: { value: 'cheerful' } });
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '1.25' } });
    fireEvent.change(screen.getByLabelText('Pitch (%)'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Volume (%)'), { target: { value: '-5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    await waitFor(() => expect(api.generateAzureSpeech).toHaveBeenCalledWith('user-key', {
      input: '\u4f60\u597d\uff0c\u4e16\u754c\u3002',
      voice: 'zh-CN-XiaoxiaoMultilingualNeural',
      locale: 'zh-CN',
      style: 'cheerful',
      speed: 1.25,
      pitch: 3,
      volume: -5,
      output_format: 'mp3',
    }, '/api/tts/azure-speech', expect.any(Function), expect.any(AbortSignal)));
    expect(foundryRequest).not.toHaveBeenCalled();
    expect(await screen.findByLabelText('Generated speech audio player')).toBeTruthy();
    expect(screen.getByText(/Azure AI Speech · zh-CN-XiaoxiaoMultilingualNeural · zh-CN · mp3/)).toBeTruthy();
  });

  it('explains when Azure AI Speech is selected but is not configured', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue({
      ...appConfig,
      azureSpeech: { ...appConfig.azureSpeech!, enabled: false },
    });

    renderPage();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Azure AI Speech' }));

    expect(await screen.findByText('Azure AI Speech is not configured')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Generate' }).hasAttribute('disabled')).toBe(true);
  });

  it('requires a recognizable voice locale to match without changing either input silently', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    const generate = vi.spyOn(api, 'generateAzureSpeech');
    renderPage();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Speech engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Azure AI Speech' }));
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Hello.' } });
    const voice = screen.getByLabelText('Voice') as HTMLInputElement;
    expect(voice.value).toBe('zh-CN-XiaoxiaoMultilingualNeural');
    expect(screen.getByRole('button', { name: 'Generate' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    fireEvent.change(screen.getByLabelText('Locale'), { target: { value: 'en-US' } });
    expect(voice.value).toBe('zh-CN-XiaoxiaoMultilingualNeural');
    expect(screen.getByRole('button', { name: 'Generate' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(voice, { target: { value: 'customVoice_1' } });
    expect(screen.getByRole('button', { name: 'Generate' }).hasAttribute('disabled')).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it('loads metadata only and fetches audio on Download or Resume', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    vi.mocked(history.listTtsHistory).mockResolvedValue([{
      id: 'tts-entry-1',
      createdAt: 1,
      engine: 'foundry',
      model: 'gpt-4o-mini-tts',
      input: 'Saved speech.',
      voice: 'coral',
      outputFormat: 'mp3',
      contentType: 'audio/mpeg',
      audioBytes: 512,
      parameters: { speed: 1.25, instructions: 'Warm and clear.' },
    }]);
    vi.mocked(history.getTtsHistoryAudio).mockResolvedValue(new Blob(['saved-audio'], { type: 'audio/mpeg' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:saved-speech' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    const downloadClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const generate = vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['generated']));

    renderPage('/tts/history');

    expect(await screen.findByText('Saved speech.')).toBeTruthy();
    expect(history.getTtsHistoryAudio).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Generated speech audio player')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(history.getTtsHistoryAudio).toHaveBeenCalledTimes(1));
    expect(downloadClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Generated speech audio player')).toBeNull();

    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => {
      expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('Saved speech.');
    });
    expect((screen.getByLabelText('Voice') as HTMLInputElement).value).toBe('coral');
    await waitFor(() => {
      expect((screen.getByLabelText('Generated speech audio player') as HTMLAudioElement).getAttribute('src')).toBe('blob:saved-speech');
    });
    expect((screen.getByLabelText('Transcript') as HTMLElement).textContent).toBe('Saved speech.');
    expect(history.getTtsHistoryAudio).toHaveBeenCalledTimes(2);
    expect(history.getTtsHistoryAudio).toHaveBeenLastCalledWith('user-key', 'tts-entry-1', expect.any(AbortSignal));
    expect(generate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    expect((screen.getByLabelText('Speed') as HTMLInputElement).value).toBe('1.25');
    expect((screen.getByLabelText('Voice instructions') as HTMLTextAreaElement).value).toBe('Warm and clear.');
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('Voice') as HTMLInputElement).value).toBe('alloy');
    expect(history.getTtsHistoryAudio).toHaveBeenCalledTimes(2);
  });

  it('tracks Generate and History in the URL and responds to browser back and forward', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    vi.mocked(history.listTtsHistory).mockResolvedValue([]);

    renderNavigablePage();
    expect(screen.getByTestId('current-path').textContent).toBe('/tts');
    expect(screen.getByRole('tab', { name: 'TTS' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/tts/history'));
    expect(screen.getByRole('tab', { name: 'History' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'history-back' }));
    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/tts'));
    expect(screen.getByRole('tab', { name: 'TTS' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'history-forward' }));
    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/tts/history'));
    expect(screen.getByRole('tab', { name: 'History' }).getAttribute('aria-selected')).toBe('true');
  });

  it('makes New reset the form and preview without clearing history', async () => {
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['audio'], { type: 'audio/mpeg' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:generated-speech' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });

    renderPage();
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Keep this text.' } });
    fireEvent.change(screen.getByLabelText('Voice'), { target: { value: 'coral' } });
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect((screen.getByLabelText('Generated speech audio player') as HTMLAudioElement)
      .getAttribute('src')).toBe('blob:generated-speech'));

    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect((screen.getByLabelText('Generated speech audio player') as HTMLAudioElement).hasAttribute('src')).toBe(false);
    expect(screen.queryByLabelText('Transcript')).toBeNull();
    expect((screen.getByLabelText('Text') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('Voice') as HTMLInputElement).value).toBe('alloy');
    expect(screen.queryByLabelText('Speed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More parameters' }));
    expect((screen.getByLabelText('Speed') as HTMLInputElement).value).toBe('1');
    expect(history.deleteTtsHistoryEntry).not.toHaveBeenCalled();
  });

  it('does not show a preview Clear action', async () => {
    localStorage.setItem('ai-proxy-hub.app.lang', 'zh');
    vi.spyOn(config, 'useConfig').mockReturnValue(appConfig);
    vi.spyOn(api, 'generateSpeech').mockResolvedValue(new Blob(['audio'], { type: 'audio/mpeg' }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:generated-speech' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });

    renderPage();
    fireEvent.change(screen.getByLabelText('\u6587\u672c'), { target: { value: '\u4f60\u597d\u3002' } });
    fireEvent.click(screen.getByRole('button', { name: '\u751f\u6210' }));
    await screen.findByLabelText('\u751f\u6210\u8bed\u97f3\u64ad\u653e\u5668');

    expect(screen.queryByRole('button', { name: '\u6e05\u7a7a' })).toBeNull();
    expect(screen.queryByRole('button', { name: '\u5168\u90e8\u6e05\u7a7a' })).toBeNull();
  });
});
