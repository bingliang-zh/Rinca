import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configuredProviderSwitches, getActiveProviders, isProvider } from '../../src/providers';

let dataDir: string;
const originalDataDir = process.env.AI_PROXY_HUB_DATA_DIR;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-providers-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
});

afterEach(async () => {
  (await import('../../src/db')).closeDbForTests();
  if (originalDataDir === undefined) delete process.env.AI_PROXY_HUB_DATA_DIR;
  else process.env.AI_PROXY_HUB_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('provider activation from saved credentials', () => {
  it('retains disconnected Copilot and Azure in the provider registry', () => {
    process.env.GITHUB_COPILOT_ENABLED = '1';
    process.env.AZURE_OPENAI_ENDPOINT = 'https://legacy.example';
    process.env.AZURE_OPENAI_API_KEY = 'legacy-key';
    try {
      expect(getActiveProviders()).toContain('copilot');
      expect(getActiveProviders()).toContain('azure');
      expect(isProvider('copilot')).toBe(true);
      expect(configuredProviderSwitches()).not.toContain('copilot');
    } finally {
      delete process.env.GITHUB_COPILOT_ENABLED;
      delete process.env.AZURE_OPENAI_ENDPOINT;
      delete process.env.AZURE_OPENAI_API_KEY;
    }
  });

  it('activates Azure only from saved endpoint and key', async () => {
    const { saveServiceConfig } = await import('../../src/serviceConfig');
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example' });
    expect(getActiveProviders()).toContain('azure');
    saveServiceConfig({ azureLlmKey: 'saved-key' });
    expect(getActiveProviders()).toContain('azure');
    expect(configuredProviderSwitches()).toContain('azure');
  });

  it('activates Copilot only when a GitHub token is saved', () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'gh_test' }));
    expect(getActiveProviders()).toContain('copilot');
    expect(isProvider('copilot')).toBe(true);
    expect(configuredProviderSwitches()).toContain('copilot');
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: '  ' }));
    expect(getActiveProviders()).toContain('copilot');
  });
});
