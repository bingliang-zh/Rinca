// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LangProvider } from '../i18n/i18n';
import { MediaApiPage } from './MediaApiPage';

describe('Media API manual', () => {
  afterEach(() => { cleanup(); localStorage.clear(); });

  it('documents image generation and the existing speech APIs with same-origin examples', () => {
    window.history.replaceState({}, '', '/app/manual/media-api');
    render(
      <LangProvider>
        <MediaApiPage />
      </LangProvider>,
    );

    let content = document.body.textContent ?? '';
    expect(content).toContain('Image generation');
    expect(content).toContain('http://localhost:3000/api/image/gen');
    expect(content).toContain('b64_json');
    fireEvent.click(screen.getByRole('tab', { name: 'TTS' }));
    content = document.body.textContent ?? '';
    expect(content).toContain('http://localhost:3000/api/tts/azure-speech');
    expect(content).toContain('XiaoxiaoMultilingualNeural');
    expect(content).toContain('http://localhost:3000/api/tts/foundry');
    expect(content).toContain('TTS_MODEL_FROM_EXTRA');
    expect(content).toContain('Authorization: Bearer $AI_PROXY_HUB_API_KEY');
  });

  it.each([
    ['en', 'Breeze TTS 2 (voice design)', 'Copy', 'Admin', 'Research and non-commercial', 'UTF-16', 'default 1', 'default 42'],
    ['zh', 'Breeze TTS 2\uff08\u58f0\u97f3\u8bbe\u8ba1\uff09', '\u590d\u5236', '\u7ba1\u7406', '\u7814\u7a76\u548c\u975e\u5546\u4e1a', 'UTF-16', '\u9ed8\u8ba4 1', '\u9ed8\u8ba4 42'],
  ])('documents native Breeze discovery, fields, PCM, and setup in %s', (lang, heading, copyLabel, adminLabel, license, lengthUnit, cfgDefault, seedDefault) => {
    localStorage.setItem('ai-proxy-hub.app.lang', lang);
    window.history.replaceState({}, '', '/app/manual/media-api');
    render(<LangProvider><MediaApiPage /></LangProvider>);
    fireEvent.click(screen.getByRole('tab', { name: 'TTS' }));
    const section = screen.getByRole('heading', { name: heading }).closest('section')!;
    const content = section.textContent ?? '';
    const snippets = Array.from(section.querySelectorAll('pre code'), (node) => node.textContent ?? '');
    expect(snippets[0]).toContain(`${window.location.origin}/api/tts/config`);
    const synthesis = snippets.find((code) => code.includes('/api/tts/breeze'))!;
    expect(synthesis).toContain(`${window.location.origin}/api/tts/breeze`);
    expect(synthesis).toContain('Authorization: Bearer $AI_PROXY_HUB_API_KEY');
    expect(synthesis).toContain('curl --fail-with-body');
    expect(synthesis).toContain('--dump-header speech-headers.txt');
    expect(synthesis).toContain('--output speech.pcm');
    for (const field of ['text', 'instruction', 'cfg_scale', 'seed']) {
      expect(synthesis).toContain(`--form-string '${field}=`);
    }
    for (const field of ['instructions=', 'model=', 'voice=', 'response_format=', 'reference_audio=']) {
      expect(synthesis).not.toContain(field);
    }
    expect(synthesis).not.toContain('Content-Type: application/json');
    expect(synthesis).not.toContain('--retry');
    for (const value of ['breezeTts.enabled', 'breezeTts.model', 'breezeTts.speechPath', 'audio/pcm', 'S0', 's16le', 'X-TTS-History-Id', '/api/tts/history', '4096', '1500', '2147483647', '400', '409', '503', lengthUnit, cfgDefault, seedDefault, license]) {
      expect(content).toContain(value);
    }
    const wrapping = snippets.find((code) => code.includes('wave.open'))!;
    expect(wrapping).toContain('setnchannels(1)');
    expect(wrapping).toContain('setsampwidth(2)');
    expect(wrapping).toContain('setframerate(24000)');
    expect(wrapping).toContain('writeframes');
    const setup = within(section).getByRole('link', { name: new RegExp(adminLabel) });
    expect(setup.getAttribute('href')).toBe('/admin/services');
    expect(content).toContain('Ping');
    expect(content).toContain('Apply');
    expect(content).not.toContain('host.docker.internal');
    expect(content).not.toContain('10.0.0.75');
    expect(content).not.toContain('manual.mediaApi.');
    expect(within(section).getAllByRole('button', { name: copyLabel })).toHaveLength(3);
  });

  it.each([
    ['en', 'Image', 'Authentication', 'Image generation'],
    ['zh', '\u56fe\u50cf', '\u9274\u6743', '\u56fe\u50cf\u751f\u6210'],
  ])('switches between image and all TTS manuals while keeping authentication in %s', (lang, image, authentication, imageHeading) => {
    localStorage.setItem('ai-proxy-hub.app.lang', lang);
    render(<LangProvider><MediaApiPage /></LangProvider>);
    const imageTab = screen.getByRole('tab', { name: image });
    const ttsTab = screen.getByRole('tab', { name: 'TTS' });
    const tablist = imageTab.closest('[role="tablist"]')!;
    expect(imageTab.getAttribute('aria-selected')).toBe('true');
    expect(ttsTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(imageTab.id);
    expect(screen.getByRole('heading', { name: authentication })).toBeTruthy();
    expect(screen.getByRole('heading', { name: imageHeading })).toBeTruthy();
    expect(screen.queryByText('Breeze TTS 2 (voice design)')).toBeNull();
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(ttsTab.getAttribute('aria-selected')).toBe('true');
    expect(imageTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(ttsTab.id);
    expect(screen.getByRole('heading', { name: authentication })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: imageHeading })).toBeNull();
    expect(document.body.textContent).toContain('/api/tts/azure-speech');
    expect(document.body.textContent).toContain('/api/tts/foundry');
    expect(document.body.textContent).toContain('/api/tts/breeze');
    fireEvent.click(imageTab);
    expect(imageTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: imageHeading })).toBeTruthy();
    expect(document.body.textContent).not.toContain('/api/tts/breeze');
  });
});
