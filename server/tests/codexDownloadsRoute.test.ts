import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-codex-downloads-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Codex public downloads', () => {
  it('serves anonymous install scripts outside /api auth', async () => {
    await startApp();

    const sh = await realFetch(`${baseUrl}/downloads/codex/install.sh`);
    const ps1 = await realFetch(`${baseUrl}/downloads/codex/install.ps1`);

    expect(sh.status).toBe(200);
    const shText = await sh.text();
    expect(shText).toContain('codex --no-daemon --profile bl-preview');
    expect(shText).toContain('bl.token');
    expect(shText).not.toContain('model-catalogs');
    expect(shText).not.toContain('bl.json');
    expect(ps1.status).toBe(200);
    const psText = await ps1.text();
    expect(psText).toContain('Press Enter without typing a new key to keep using it.');
    expect(psText).not.toContain('model-catalogs');
    expect(psText).not.toContain('bl.json');
    expect(psText).toContain('Invoke-CodexConfig "apply"');
    expect(psText).not.toContain('FromBase64String');
    expect(psText).not.toContain('$CatalogDir');
    expect(psText).toContain('import copy, datetime, json');
    expect(psText).toContain('model_catalog_url');
  });

  it('does not expose a static Codex model catalog', async () => {
    await startApp();

    const res = await realFetch(`${baseUrl}/downloads/codex/model-catalogs/bl.json`);
    expect(res.status).toBe(404);
    expect((await realFetch(`${baseUrl}/downloads/codex/model-catalogs/other.json`)).status).toBe(404);
  });
});

describe('Claude Code public downloads', () => {
  it('serves anonymous install scripts configured for the request origin', async () => {
    await startApp();

    const sh = await realFetch(`${baseUrl}/downloads/claude-code/install.sh`);
    const ps1 = await realFetch(`${baseUrl}/downloads/claude-code/install.ps1`);

    expect(sh.status).toBe(200);
    const shellScript = await sh.text();
    expect(shellScript).toContain('PROD_BASE_URL="https://ai.example.invalid/api"');
    expect(shellScript).toContain('PREVIEW_BASE_URL="https://ai-preview.example.invalid/api"');
    expect(shellScript).toContain('PREVIEW_OPUS_MODEL="deepseek-v4-flash-0731"');
    expect(shellScript).toContain('PREVIEW_CUSTOM_MODEL="qwen3.8-27b-nvfp4"');
    expect(shellScript).toContain('PREVIEW_HAIKU_MODEL="deepseek-v4-flash-0731"');
    expect(shellScript).toContain('Choose [1-2, default 1]');
    expect(shellScript).toContain('Claude Code primary model [$OPUS_MODEL]');
    expect(shellScript).toContain('ANTHROPIC_BASE_URL');
    expect(shellScript).toContain('ANTHROPIC_DEFAULT_OPUS_MODEL');
    expect(shellScript).toContain('claude auth status --text');
    expect(ps1.status).toBe(200);
    const psScript = await ps1.text();
    expect(psScript).toContain('$ProdBaseUrl = "https://ai.example.invalid/api"');
    expect(psScript).toContain('$PreviewBaseUrl = "https://ai-preview.example.invalid/api"');
    expect(psScript).toContain('$PreviewOpusModel = "deepseek-v4-flash-0731"');
    expect(psScript).toContain('$PreviewCustomModel = "qwen3.8-27b-nvfp4"');
    expect(psScript).toContain('$PreviewHaikuModel = "deepseek-v4-flash-0731"');
    expect(psScript).toContain('Press Enter without typing a new key to keep using it.');
  });
});
