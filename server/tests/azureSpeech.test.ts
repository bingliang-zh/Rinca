import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

async function loadAzureSpeech() {
  return import('../src/azureSpeech');
}

function speechRequest(body: unknown): Request {
  return { requestId: 'azure-speech-test', body } as Request;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-azure-speech-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-secret' });
});

afterEach(async () => {
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Ignore cleanup failures if a test failed before database initialization.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Azure AI Speech', () => {
  it('escapes SSML text and attributes and emits native neural voice markup', async () => {
    const { buildAzureSpeechSsml } = await loadAzureSpeech();
    const ssml = buildAzureSpeechSsml({
      text: `Hello <world> & "friends"`,
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      style: 'newscast',
      speed: 1.2,
      pitch: -2,
      volume: 5,
    });

    expect(ssml).toContain('xml:lang="zh-CN"');
    expect(ssml).toContain('<voice name="zh-CN-XiaoxiaoNeural">');
    expect(ssml).toContain('<mstts:express-as style="newscast">');
    expect(ssml).toContain('<prosody rate="20%" pitch="-2%" volume="+5%">');
    expect(ssml).toContain('Hello &lt;world&gt; &amp; &quot;friends&quot;');
  });

  it('uses a separate regional subscription-key request and returns binary audio', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
      const headers = new Headers(init?.headers);
      expect(headers.get('Ocp-Apim-Subscription-Key')).toBe('speech-secret');
      expect(headers.get('Authorization')).toBeNull();
      expect(headers.get('Content-Type')).toBe('application/ssml+xml');
      expect(headers.get('X-Microsoft-OutputFormat')).toBe('riff-24khz-16bit-mono-pcm');
      expect(String(init?.body)).toContain('<voice name="zh-CN-XiaoxiaoNeural">');
      return new Response(Buffer.from([0, 1, 2, 255]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    });

    const result = await proxyAzureSpeechRequest(speechRequest({
      input: '你好',
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      style: 'cheerful',
      speed: 1.1,
      pitch: 2,
      volume: -3,
      output_format: 'wav',
    }), fetcher);

    expect(result.status).toBe(200);
    expect(result.contentType).toBe('audio/wav');
    expect(result.body).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(result.metadata).toMatchObject({
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      style: 'cheerful',
      speed: 1.1,
      pitch: 2,
      volume: -3,
      output_format: 'wav',
    });
  });

  it('returns SDK audio and source-indexed word-boundary timing only when requested', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const synthesize = vi.fn(async () => ({
        audio: Buffer.from([9, 8, 7]),
        boundaries: [{
          text: '你好',
          textOffset: 0,
          wordLength: 2,
          audioOffsetTicks: 500_000,
          durationTicks: 6_500_000,
        }],
      }));

    const result = await proxyAzureSpeechRequest(speechRequest({
      input: '你好',
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      output_format: 'wav',
      include_word_boundaries: true,
    }), vi.fn(), synthesize);

    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0][0]).toMatchObject({
      region: 'eastus',
      key: 'speech-secret',
      voice: 'zh-CN-XiaoxiaoNeural',
      format: 'wav',
      ssml: expect.stringContaining('<voice name="zh-CN-XiaoxiaoNeural">'),
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual(Buffer.from([9, 8, 7]));
    expect(result.contentType).toBe('audio/wav');
    expect(result.wordBoundaries).toEqual([{
      text: '你好',
      text_offset: 0,
      word_length: 2,
      audio_offset_ms: 50,
      duration_ms: 650,
    }]);
    expect(JSON.stringify(result.metadata)).not.toContain('你好');
  });

  it('rejects a non-boolean word-boundary option before synthesis', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const synthesize = vi.fn();
    const result = await proxyAzureSpeechRequest(speechRequest({
      input: 'hello',
      voice: 'en-US-JennyNeural',
      locale: 'en-US',
      include_word_boundaries: 'true',
    }), vi.fn(), synthesize);

    expect(result.status).toBe(400);
    expect(result.metadata.code).toBe('azure_speech_invalid_request');
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('sanitizes SDK failures instead of returning provider details or input text', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const privateInput = 'private-narration-content';
    const synthesize = vi.fn(async () => {
      throw new Error(`SDK failure echoed ${privateInput}`);
    });
    const result = await proxyAzureSpeechRequest(speechRequest({
      input: privateInput,
      voice: 'en-US-JennyNeural',
      locale: 'en-US',
      include_word_boundaries: true,
    }), vi.fn(), synthesize);

    expect(result.status).toBe(502);
    expect(result.error).toBe('Azure AI Speech request failed (network or upstream error)');
    expect(result.body.toString()).not.toContain(privateInput);
    expect(result.body.toString()).not.toContain('SDK failure');
  });

  it('rejects malformed synthesis options before any upstream request', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const fetcher = vi.fn();
    const invalid = [
      { input: 'hello', voice: 'voice', locale: 'en-US', speed: 3 },
      { input: 'hello', voice: 'voice', locale: 'en-US', pitch: 51 },
      { input: 'hello', voice: 'voice', locale: 'en-US', output_format: 'ogg' },
      { input: 'hello', voice: 'voice', locale: 'en-US', style: '<script>' },
    ];

    for (const body of invalid) {
      const result = await proxyAzureSpeechRequest(speechRequest(body), fetcher);
      expect(result.status).toBe(400);
      expect(result.metadata.code).toBe('azure_speech_invalid_request');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not echo upstream error bodies that might contain private text', async () => {
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const privateInput = 'very-private-spoken-text';
    const result = await proxyAzureSpeechRequest(speechRequest({
      input: privateInput,
      voice: 'en-US-JennyNeural',
      locale: 'en-US',
    }), async () => new Response(JSON.stringify({ message: `Could not synthesize ${privateInput}` }), { status: 400 }));

    expect(result.status).toBe(400);
    expect(JSON.stringify(result)).not.toContain(privateInput);
    expect(result.error).not.toContain(privateInput);
    expect(result.body.toString()).not.toContain(privateInput);
    expect(result.body.toString()).toContain('HTTP 400');
  });

  it('does not send requests when its independent region or key is missing', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ azureSpeechKey: '' });
    const { proxyAzureSpeechRequest } = await loadAzureSpeech();
    const fetcher = vi.fn();
    const result = await proxyAzureSpeechRequest(speechRequest({
      input: 'Hello',
      voice: 'en-US-JennyNeural',
      locale: 'en-US',
    }), fetcher);

    expect(result.status).toBe(503);
    expect(result.metadata.code).toBe('azure_speech_not_configured');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
