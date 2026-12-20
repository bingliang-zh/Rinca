import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateAzureSpeech, generateBreezeSpeech, generateSpeech, probeToken } from './api';

function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('native TTS request cancellation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['foundry', 'azure-speech', 'breeze'])('passes the caller signal through %s fetch', async (engine) => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0, 0]), { headers: { 'content-type': 'audio/pcm' } }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    if (engine === 'foundry') await generateSpeech('', { model: 'tts-1', input: 'Hello.', voice: 'alloy', speed: 1, response_format: 'pcm' }, undefined, controller.signal);
    else if (engine === 'azure-speech') await generateAzureSpeech('', { input: 'Hello.', voice: 'en-US-JennyNeural', locale: 'en-US', speed: 1, pitch: 0, volume: 0, output_format: 'pcm' }, undefined, undefined, controller.signal);
    else await generateBreezeSpeech('', { text: 'Hello.', instruction: '', cfg_scale: 4, seed: 42 }, undefined, controller.signal);
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
  });
});

describe('probeToken', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('rejects with invalid when the server answers 401', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: { message: 'Invalid API key' } })));
    await expect(probeToken('cpx_stale')).resolves.toBe('invalid');
  });

  it('reports ok for a 200 response', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { image: { models: [], defaultModel: '' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(probeToken('cpx_live')).resolves.toBe('ok');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/image/config');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cpx_live');
  });

  it('reports error for non-auth failures without logging the user out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(500)));
    await expect(probeToken('cpx_live')).resolves.toBe('error');
  });

  it('reports error when the network call throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await expect(probeToken('cpx_live')).resolves.toBe('error');
  });
});

describe('generateSpeech', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts the adjustable TTS options and returns binary audio', async () => {
    const audio = new Blob([new Uint8Array([1, 2, 255])], { type: 'audio/mpeg' });
    const fetchMock = vi.fn(async () => new Response(audio, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'X-TTS-History-Id': 'entry-1' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const options = {
      model: 'gpt-4o-mini-tts',
      input: 'Hello there.',
      voice: 'coral',
      instructions: 'Speak gently.',
      speed: 1.2,
      response_format: 'mp3',
    };

    const onHistoryId = vi.fn();
    const result = await generateSpeech('cpx_test', options, onHistoryId);
    expect(result.type).toBe('audio/mpeg');
    expect([...new Uint8Array(await result.arrayBuffer())]).toEqual([1, 2, 255]);
    expect(onHistoryId).toHaveBeenCalledWith('entry-1');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/tts/foundry');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cpx_test');
    expect(JSON.parse(String(init.body))).toEqual(options);
  });

  it('turns a JSON upstream error into a useful message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(422, {
      error: 'Foundry speech request failed',
      message: 'unsupported voice',
    })));
    await expect(generateSpeech('cpx_test', {
      model: 'gpt-4o-mini-tts',
      input: 'Hello.',
      voice: 'invalid-voice',
      speed: 1,
      response_format: 'mp3',
    })).rejects.toThrow('unsupported voice');
  });
});

describe('Azure AI Speech client API', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts only Azure-native voice options to the distinct SSML synthesis route', async () => {
    const fetchMock = vi.fn(async () => new Response(new Blob(['native-audio'], { type: 'audio/mpeg' }), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const payload = {
      input: '\u4f60\u597d',
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      style: 'cheerful',
      speed: 1.1,
      pitch: 2,
      volume: -3,
      output_format: 'mp3' as const,
    };

    const result = await generateAzureSpeech('cpx_test', payload);
    expect(result.type).toBe('audio/mpeg');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/tts/azure-speech');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cpx_test');
    expect(JSON.parse(String(init.body))).toEqual(payload);
    expect(JSON.parse(String(init.body))).not.toHaveProperty('model');
    expect(JSON.parse(String(init.body))).not.toHaveProperty('response_format');
  });
});
