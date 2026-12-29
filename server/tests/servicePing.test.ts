import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
let upstream: Server;
let baseUrl = '';
let seenAzureAuth = '';
const ORIGINAL_AZURE_SPEECH_REGION = process.env.AZURE_SPEECH_REGION;
const ORIGINAL_AZURE_SPEECH_KEY = process.env.AZURE_SPEECH_KEY;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-service-ping-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  delete process.env.AZURE_SPEECH_REGION;
  delete process.env.AZURE_SPEECH_KEY;
  upstream = createServer((req, res) => {
    if (req.url === '/openai/v1/models') {
      seenAzureAuth = String(req.headers.authorization ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'image-model' }] }));
      return;
    }
    if (req.url === '/system_stats') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ system: { os: 'linux' } }));
      return;
    }
    if (req.url === '/queue') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ queue_running: [['running']], queue_pending: [['waiting'], ['waiting-2']] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('missing upstream address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  if (ORIGINAL_AZURE_SPEECH_REGION === undefined) delete process.env.AZURE_SPEECH_REGION;
  else process.env.AZURE_SPEECH_REGION = ORIGINAL_AZURE_SPEECH_REGION;
  if (ORIGINAL_AZURE_SPEECH_KEY === undefined) delete process.env.AZURE_SPEECH_KEY;
  else process.env.AZURE_SPEECH_KEY = ORIGINAL_AZURE_SPEECH_KEY;
  vi.unstubAllGlobals();
  const db = await import('../src/db');
  db.closeDbForTests();
  rmSync(dataDir, { recursive: true, force: true });
  seenAzureAuth = '';
});

describe('extra service ping', () => {
  it('checks Azure with a read-only models request and never returns the key', async () => {
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('azure', {
      foundryImageEndpoint: `${baseUrl}/openai/v1`,
      foundryImageKey: 'azure-secret',
    });

    expect(result).toMatchObject({ service: 'azure', ok: true, status: 200, path: '/models' });
    expect(seenAzureAuth).toBe('Bearer azure-secret');
    expect(JSON.stringify(result)).not.toContain('azure-secret');
  });

  it('checks ComfyUI with ComfyUI system stats without enqueueing work', async () => {
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('comfyui', { comfyuiBaseUrl: baseUrl });

    expect(result).toMatchObject({ service: 'comfyui', ok: true, status: 200, path: '/system_stats' });
  });

  it('checks ComfyUI queue shape and reports counts without task details', async () => {
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('comfyui-queue', { comfyuiBaseUrl: baseUrl });

    expect(result).toMatchObject({
      service: 'comfyui-queue',
      ok: true,
      status: 200,
      path: '/queue',
      responsePreview: 'Queue endpoint is valid (1 running, 2 waiting)',
    });
    expect(JSON.stringify(result)).not.toContain('waiting-2');
  });

  it('fails the ComfyUI queue check when standard queue lists are missing', async () => {
    const fetchMock = vi.fn(async () => new Response('{"queue_running":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('comfyui-queue', { comfyuiBaseUrl: baseUrl });

    expect(result).toMatchObject({ service: 'comfyui-queue', ok: false, path: '/queue' });
    expect(result.error).toContain('queue_pending');
  });

  it('checks Engine Ops status using the pairing bearer token without disclosing it', async () => {
    const { registerPairedEngineMedia } = await import('./helpers/engineMediaFixture');
    const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
    const engine = await registerPairedEngineMedia({
      origin: baseUrl,
      dataToken: 'ops-secret',
      media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${baseUrl}/ops/comfyui/v1/status`);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ops-secret');
      return new Response('{"available":true}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { pingService } = await import('../src/servicePing');
      const result = await pingService('comfyui-ops', {
        comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' },
      });
      expect(result).toMatchObject({ ok: true, path: '/v1/status' });
      expect(JSON.stringify(result)).not.toContain('ops-secret');
    } finally {
      closeAllEngineHardwareConnectionsForTests();
    }
  });

  it('does not expose an Engine Ops bearer token in a transport failure', async () => {
    const { registerPairedEngineMedia } = await import('./helpers/engineMediaFixture');
    const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
    const engine = await registerPairedEngineMedia({
      origin: baseUrl,
      dataToken: 'ops-secret',
      media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('request failed with ops-secret'); }));
    try {
      const { pingService } = await import('../src/servicePing');
      const result = await pingService('comfyui-ops', {
        comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' },
      });
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).not.toContain('ops-secret');
    } finally {
      closeAllEngineHardwareConnectionsForTests();
    }
  });

  it('reports missing credentials without making a request', async () => {
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('azure', { foundryImageEndpoint: `${baseUrl}/openai/v1` });

    expect(result).toMatchObject({ service: 'azure', ok: false, path: '/models' });
    expect(result.error).toContain('foundryImageKey is required');
    expect(seenAzureAuth).toBe('');
  });

  it('checks Azure AI Speech with a small token exchange without exposing the token or key', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://eastus.api.cognitive.microsoft.com/sts/v1.0/issueToken');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get('Ocp-Apim-Subscription-Key')).toBe('speech-secret');
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/x-www-form-urlencoded');
      return new Response('private-token', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('azure-speech', {
      azureSpeechRegion: 'eastus',
      azureSpeechKey: 'speech-secret',
    });

    expect(result).toMatchObject({
      service: 'azure-speech',
      ok: true,
      status: 200,
      endpoint: 'https://eastus.api.cognitive.microsoft.com',
      path: '/sts/v1.0/issueToken',
      responsePreview: 'Authentication succeeded',
    });
    expect(JSON.stringify(result)).not.toContain('speech-secret');
    expect(JSON.stringify(result)).not.toContain('private-token');
  });

  it('does not ping Azure AI Speech without its separate key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { pingService } = await import('../src/servicePing');
    const result = await pingService('azure-speech', { azureSpeechRegion: 'eastus' });

    expect(result).toMatchObject({ service: 'azure-speech', ok: false });
    expect(result.error).toContain('azureSpeechKey is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not return an upstream error body or accept an empty token as success', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('sensitive-upstream-body', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { pingService } = await import('../src/servicePing');
    const input = { azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-secret' };

    const rejected = await pingService('azure-speech', input);
    expect(rejected).toMatchObject({ ok: false, status: 401 });
    expect(JSON.stringify(rejected)).not.toContain('sensitive-upstream-body');
    const empty = await pingService('azure-speech', input);
    expect(empty).toMatchObject({ ok: false, status: 200 });
    expect(empty.error).toContain('empty authentication token');
  });
});
