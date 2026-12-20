import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'azure-split-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.resetModules();
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('copies the legacy connection once and keeps future LLM/media changes independent', async () => {
  const { getDb } = await import('../src/db');
  const insert = getDb().prepare('INSERT INTO service_config (key,value,updated_at) VALUES (?,?,?)');
  insert.run('foundryImageEndpoint', 'https://legacy.test/openai/v1', 1);
  insert.run('foundryImageKey', 'legacy-secret', 1);
  getDb().prepare("DELETE FROM service_config WHERE key IN ('azureLlmEndpoint','azureLlmKey')").run();
  const config = await import('../src/serviceConfig');
  expect(config.getAzureOpenAiConfig()).toEqual({ baseUrl: 'https://legacy.test/openai/v1', apiKey: 'legacy-secret' });
  config.saveServiceConfig({ foundryImageEndpoint: 'https://media.test', foundryImageKey: 'media-secret' });
  expect(config.getAzureOpenAiConfig()?.apiKey).toBe('legacy-secret');
  config.saveServiceConfig({ azureLlmEndpoint: 'https://llm.test', azureLlmKey: 'llm-secret' });
  expect(config.getServiceConfig().foundryImageKey).toBe('media-secret');
  expect(config.getAzureOpenAiConfig()).toEqual({ baseUrl: 'https://llm.test/openai/v1', apiKey: 'llm-secret' });
  expect(config.publicServiceConfig().azureLlm).toMatchObject({ endpoint: 'https://llm.test', apiKey: 'llm-secret', hasKey: true });
  expect(JSON.stringify(config.publicServiceConfig())).toContain('llm-secret');
});

it('does not resurrect a cleared LLM key from the media connection', async () => {
  const config = await import('../src/serviceConfig');
  config.saveServiceConfig({ foundryImageEndpoint: 'https://media.test', foundryImageKey: 'media-secret' });
  config.saveServiceConfig({ azureLlmEndpoint: 'https://llm.test', azureLlmKey: null });
  expect(config.getAzureOpenAiConfig()).toBeNull();
  expect(config.getServiceConfig().foundryImageKey).toBe('media-secret');
});
