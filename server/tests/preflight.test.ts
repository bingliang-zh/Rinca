import { buildCodexModelCatalog } from '../src/codexCatalog';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CODEX_KNOWN_MODEL_METADATA } from '../src/codexSetup';
import { missingProviderCatalogChecks, runAdminPreflightNode, runExtraProviderPreflightChecks, summarizePreflight, type PreflightCheck } from '../src/preflight';

function row(status: PreflightCheck['status']): PreflightCheck {
  return { id: status, group: 'Core', label: status, status, reason: status, durationMs: 0 };
}

describe('preflight report summary', () => {
  it('fails detection for every active provider missing from diagnostics', () => {
    const checks = missingProviderCatalogChecks(['self-host', 'deepseek'], [{ provider: 'self-host' }], 0);
    expect(checks).toEqual([expect.objectContaining({
      id: 'provider.catalog.deepseek',
      status: 'fail',
      reason: expect.stringContaining('missing'),
    })]);
  });
  it('uses failure over warning and warning over pass for the overall state', () => {
    expect(summarizePreflight([row('pass')])).toEqual({
      status: 'pass',
      summary: { pass: 1, warning: 0, fail: 0, skipped: 0 },
    });
    expect(summarizePreflight([row('pass'), row('skipped'), row('warning')])).toEqual({
      status: 'warning',
      summary: { pass: 1, warning: 1, fail: 0, skipped: 1 },
    });
    expect(summarizePreflight([row('pass'), row('skipped'), row('warning'), row('fail')])).toEqual({
      status: 'fail',
      summary: { pass: 1, warning: 1, fail: 1, skipped: 1 },
    });
  });

  it('dispatches a single-node retry without running the full suite', async () => {
    await expect(runAdminPreflightNode({
      id: 'core.admin-auth',
      group: 'Core',
      label: 'Admin session and CSRF',
    }, {
      hubBaseUrl: 'http://127.0.0.1:4000',
      profiles: { 'self-host': 'quick', 'openai-codex': 'quick', copilot: 'quick' },
    })).resolves.toMatchObject({
      id: 'core.admin-auth',
      status: 'pass',
      reason: expect.stringContaining('retry was accepted'),
    });
  });

  it('reports an unconfigured Copilot account on retry', async () => {
      await expect(runAdminPreflightNode({
      id: 'account.copilot',
      group: 'Accounts',
      label: 'GitHub Copilot account',
    }, {
      hubBaseUrl: 'http://127.0.0.1:4000',
      profiles: { 'self-host': 'quick', 'openai-codex': 'quick' },
    })).resolves.toMatchObject({
      id: 'account.copilot',
      status: 'warning',
      reason: expect.stringContaining('not connected'),
    });
  });

  it('runs the models API metadata validation as a retryable preflight node', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-models-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    const data = [{ id: 'new-model', supported_endpoints: ['/responses'], max_model_len: 32000 }];
    const fetchMock = vi.fn(async () => Response.json({ data, models: buildCodexModelCatalog(data) }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      await expect(runAdminPreflightNode({
        id: 'provider.models-api',
        group: 'Providers',
        label: 'Hub model API · Validate Codex metadata',
      }, {
        hubBaseUrl: 'http://hub.test',
        profiles: { 'self-host': 'quick', 'openai-codex': 'quick', copilot: 'quick' },
      })).resolves.toMatchObject({
        id: 'provider.models-api',
        status: 'pass',
        reason: expect.stringContaining('Validated upstream model facts'),
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      const db = await import('../src/db');
      db.closeDbForTests();
      vi.unstubAllGlobals();
      delete process.env.AI_PROXY_HUB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('checks every registered Extra provider even when none is configured', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-extra-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    try {
      const config = (await import('../src/serviceConfig')).publicServiceConfig();
      const started: string[] = [];
      const checks = await runExtraProviderPreflightChecks(config, (node) => started.push(node.id));
      expect(checks.map((row) => row.id)).toEqual(['service.azure.ping', 'service.azure-speech.ping', 'service.breeze.ping', 'service.comfyui.ping']);
      expect(started).toEqual(checks.map((row) => row.id));
      expect(checks.every((row) => row.status === 'warning')).toBe(true);
    } finally {
      (await import('../src/db')).closeDbForTests();
      delete process.env.AI_PROXY_HUB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries Breeze TTS connectivity using its configured health endpoint', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-breeze-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    const fetchMock = vi.fn(async () => Response.json({ status: 'ok', sample_rate: 24000 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      (await import('../src/serviceConfig')).saveServiceConfig({ breezeTtsBaseUrl: 'http://breeze.test:17860' });
      const result = await runAdminPreflightNode({ id: 'service.breeze.ping', group: 'Extra services', label: 'Breeze TTS · Ping' }, {
        hubBaseUrl: 'http://hub.test', profiles: {},
      });
      expect(result).toMatchObject({ id: 'service.breeze.ping', status: 'pass', reason: expect.stringContaining('/health') });
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/health'), expect.anything());
    } finally {
      (await import('../src/db')).closeDbForTests();
      vi.unstubAllGlobals();
      delete process.env.AI_PROXY_HUB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries the Azure AI Speech connectivity node without exposing its token', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-speech-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    const fetchMock = vi.fn(async () => new Response('short-lived-token', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { saveServiceConfig } = await import('../src/serviceConfig');
      saveServiceConfig({ azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-key' });

      const result = await runAdminPreflightNode({
        id: 'service.azure-speech.ping',
        group: 'Extra services',
        label: 'Azure AI Speech · Ping',
      }, {
        hubBaseUrl: 'http://127.0.0.1:4000',
        profiles: { 'self-host': 'quick', 'openai-codex': 'quick', azure: 'quick' },
      });
      expect(result).toMatchObject({
        id: 'service.azure-speech.ping',
        status: 'pass',
        reason: expect.stringContaining('/sts/v1.0/issueToken responded with HTTP 200'),
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://eastus.api.cognitive.microsoft.com/sts/v1.0/issueToken',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(JSON.stringify(result)).not.toContain('short-lived-token');
    } finally {
      const db = await import('../src/db');
      db.closeDbForTests();
      vi.unstubAllGlobals();
      delete process.env.AI_PROXY_HUB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries the ComfyUI queue node as a read-only endpoint check', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-comfyui-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      queue_running: [['private-prompt-id']],
      queue_pending: [['private-pending-id']],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { saveServiceConfig } = await import('../src/serviceConfig');
      saveServiceConfig({ comfyuiBaseUrl: 'http://comfyui.test' });
      await expect(runAdminPreflightNode({
        id: 'service.comfyui.queue',
        group: 'Extra services',
        label: 'ComfyUI service · Queue status',
      }, {
        hubBaseUrl: 'http://127.0.0.1:4000',
        profiles: { 'self-host': 'quick', 'openai-codex': 'quick', copilot: 'quick' },
      })).resolves.toMatchObject({
        id: 'service.comfyui.queue',
        status: 'pass',
        reason: expect.stringContaining('1 running, 1 waiting'),
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://comfyui.test/queue',
        expect.objectContaining({ method: 'GET' }),
      );
    } finally {
      const db = await import('../src/db');
      db.closeDbForTests();
      vi.unstubAllGlobals();
      delete process.env.AI_PROXY_HUB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  it('retries Breeze and ComfyUI Ops service pings without disclosing credentials', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-extra-'));
    process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
    const fetchMock = vi.fn(async (url: string | URL | Request) => new Response(
      String(url).endsWith('/health') ? '{"status":"ok","sample_rate":24000}' : '{}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { registerPairedEngineMedia } = await import('./helpers/engineMediaFixture');
      const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
      const { saveServiceConfig } = await import('../src/serviceConfig');
      const engine = await registerPairedEngineMedia({
        origin: 'http://ops.test',
        dataToken: 'private-token',
        media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
      });
      saveServiceConfig({
        breezeTtsBaseUrl: 'http://breeze.test',
        comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' },
      });
      for (const [id, label] of [['service.breeze.ping', 'Breeze TTS · Ping'], ['service.comfyui-ops.ping', 'ComfyUI Ops · Ping']]) {
        const result = await runAdminPreflightNode({ id, group: 'Extra services', label }, {
          hubBaseUrl: 'http://127.0.0.1:4000', profiles: { 'self-host': 'quick', 'openai-codex': 'quick' },
        });
        expect(result.status).toBe('pass');
        expect(JSON.stringify(result)).not.toContain('private-token');
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
      closeAllEngineHardwareConnectionsForTests();
    } finally {
      const db = await import('../src/db'); db.closeDbForTests(); vi.unstubAllGlobals();
      delete process.env.AI_PROXY_HUB_DATA_DIR; rmSync(dataDir, { recursive: true, force: true });
    }
  });

});
