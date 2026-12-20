import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir = '';
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'breeze-settings-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dataDir);
  vi.stubEnv('BREEZE_TTS_BASE_URL', '');
  vi.resetModules();
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Breeze Admin connection', () => {
  it('supports live Admin settings without exposing the private origin to App clients', async () => {
    const { saveServiceConfig, publicServiceConfig } = await import('../src/serviceConfig');
    const { getExtraConfig } = await import('../src/config');
    expect(getExtraConfig().breezeTts.enabled).toBe(false);
    saveServiceConfig({ breezeTtsBaseUrl: 'http://private-breeze:17860/' });
    expect(publicServiceConfig()).toMatchObject({ breezeTts: { baseUrl: 'http://private-breeze:17860', configured: true } });
    const extra = getExtraConfig();
    expect(extra.breezeTts.enabled).toBe(true);
    expect(JSON.stringify(extra)).not.toContain('private-breeze');
    saveServiceConfig({ breezeTtsBaseUrl: '' });
    expect(getExtraConfig().breezeTts.enabled).toBe(false);
  });

  it('uses the legacy environment only until an explicit Admin value is saved', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://legacy:7860');
    const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('http://legacy:7860');
    saveServiceConfig({ azureSpeechRegion: 'eastus' });
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://legacy-next:7860');
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('http://legacy-next:7860');
    saveServiceConfig({ breezeTtsBaseUrl: '' });
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('');
    saveServiceConfig({ azureSpeechRegion: 'westus' });
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('');
  });

  it.each(['ftp://private', 'http://user:secret@private', 'http://private/v1', 'http://private/?key=secret', 'http://private/#fragment', 'not a URL'])(
    'rejects invalid origins before changing other settings: %s', async (baseUrl) => {
      const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
      saveServiceConfig({ azureSpeechRegion: 'eastus' });
      expect(() => saveServiceConfig({ azureSpeechRegion: 'westus', breezeTtsBaseUrl: baseUrl })).toThrow();
      expect(getServiceConfig().azureSpeechRegion).toBe('eastus');
    },
  );

  it('fails closed for corrupt stored settings instead of using the environment', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://legacy:7860');
    const { getDb } = await import('../src/db');
    getDb().prepare('INSERT INTO service_config (key,value,updated_at) VALUES (?,?,?)').run('breezeTtsBaseUrl', 'http://user:secret@private', Date.now());
    expect((await import('../src/config')).getExtraConfig().breezeTts.enabled).toBe(false);
  });

  it('persists the connection across database reopen and rejects oversized input', async () => {
    const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ breezeTtsBaseUrl: 'http://private-breeze:17860' });
    (await import('../src/db')).closeDbForTests();
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('http://private-breeze:17860');
    expect(() => saveServiceConfig({ breezeTtsBaseUrl: `http://${'a'.repeat(1000)}` })).toThrow();
    expect(getServiceConfig().breezeTtsBaseUrl).toBe('http://private-breeze:17860');
  });

  it.each([
    () => new Response('private upstream detail', { status: 503 }),
    () => new Response('private upstream detail'.repeat(1024)),
  ])('bounds health responses without echoing upstream data', async (response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
    const result = await (await import('../src/servicePing')).pingService('breeze', { breezeTtsBaseUrl: 'http://draft:17860' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private upstream detail');
  });

  it('pings a draft without saving or synthesizing and only returns a fixed summary', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'ok', sample_rate: 24000, secret: 'never echo' })));
    vi.stubGlobal('fetch', fetcher);
    const { pingService } = await import('../src/servicePing');
    expect(await pingService('breeze', { breezeTtsBaseUrl: 'http://draft:17860/' })).toMatchObject({
      service: 'breeze', ok: true, path: '/health', responsePreview: 'Breeze TTS is available (24 kHz PCM)',
    });
    expect(fetcher).toHaveBeenCalledWith('http://draft:17860/health', expect.objectContaining({ method: 'GET' }));
    expect((await import('../src/serviceConfig')).getServiceConfig().breezeTtsBaseUrl).toBe('');
  });

  it.each(['not JSON', '{"status":"ok","sample_rate":48000}', '{"status":"loading","sample_rate":24000}'])(
    'does not accept a foreign or unavailable health response: %s', async (body) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
      const result = await (await import('../src/servicePing')).pingService('breeze', { breezeTtsBaseUrl: 'http://draft:17860' });
      expect(result.ok).toBe(false);
      expect(result.responsePreview).toBeUndefined();
    },
  );
});
