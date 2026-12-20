import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { getClaudeCodePowerShellInstaller, getClaudeCodeShellInstaller } from '../src/claudeCodeInstaller';
import { CLAUDE_CODE_SMOKE_OK } from '../src/claudeCodeSetup';

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'claude-code-install-'));
}

function runShellInstallerWithInput(
  home: string,
  input: string,
  options: Parameters<typeof getClaudeCodeShellInstaller>[0] = {},
  discoverModels = false,
): string {
  const script = join(home, 'install.sh');
  writeFileSync(script, getClaudeCodeShellInstaller(options), 'utf8');
  const env = { ...process.env, CLAUDE_HOME: home };
  if (discoverModels) {
    delete env.AI_PROXY_HUB_SKIP_MODEL_DISCOVERY;
  } else {
    env.AI_PROXY_HUB_SKIP_MODEL_DISCOVERY = '1';
  }
  return execFileSync('/bin/sh', [script], {
    input,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

async function startCatalogServer(catalog: unknown, expectedAuth: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ['-e', `
const http = require('http');
const catalog = JSON.parse(process.env.CATALOG_JSON);
const expectedAuth = process.env.EXPECTED_AUTH;
const server = http.createServer((req, res) => {
  if (req.url !== '/api/v1/models') {
    res.writeHead(404).end();
    return;
  }
  if (expectedAuth && req.headers.authorization !== expectedAuth) {
    res.writeHead(401).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(catalog));
});
server.listen(0, '127.0.0.1', () => {
  console.log(server.address().port);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`], {
    env: {
      ...process.env,
      CATALOG_JSON: JSON.stringify(catalog),
      EXPECTED_AUTH: expectedAuth,
    },
  });
  const port = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('catalog server did not start')), 5000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      const line = stdout.trim().split(/\r?\n/)[0];
      if (line) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`catalog server exited early: ${code ?? 'signal'}`));
    });
  });
  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    close: () => new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    }),
  };
}

describe('Claude Code installer assets', () => {
  it('discovers the default production model from the API-key filtered model catalog', async () => {
    const home = makeHome();
    const catalogServer = await startCatalogServer({
      data: [
        {
          id: 'gpt-oss-120b',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        },
        {
          id: 'qwen3.8-27b-nvfp4',
          supported_endpoints: [{ path: '/messages', protocol: 'anthropic-messages' }],
          capabilities: {
            supports: {
              reasoning_effort_by_endpoint: { '/messages': ['low', 'medium', 'xhigh'] },
            },
          },
        },
        {
          id: 'deepseek-v4-flash-0731',
          supported_endpoints: [{ path: '/messages', protocol: 'anthropic-messages' }],
          capabilities: {
            supports: {
              reasoning_effort_by_endpoint: { '/messages': ['low', 'medium', 'high', 'xhigh', 'max'] },
            },
          },
        },
      ],
    }, 'Bearer cpx_qwen_only');
    try {
      const output = runShellInstallerWithInput(
        home,
        '\ncpx_qwen_only\n\n',
        { prodBaseUrl: catalogServer.baseUrl },
        true,
      );
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_BASE_URL).toBe(catalogServer.baseUrl);
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('cpx_qwen_only');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('qwen3.8-27b-nvfp4');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('DeepSeek V4 Flash (Primary)');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('DeepSeek V4 Flash (Background)');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe('Qwen 3.8 27B NVFP4');
      expect(settings.env.API_TIMEOUT_MS).toBe('900000');
      expect(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort,max_effort');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort,max_effort');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort');
      expect(settings.model).toBe('opus');
      expect(settings.availableModels).toEqual(['deepseek-v4-flash-0731', 'qwen3.8-27b-nvfp4']);
      expect(output).toContain(`Default Opus model discovered from ${catalogServer.baseUrl}/v1/models: deepseek-v4-flash-0731`);
      expect(output).toContain('Selected Opus model: deepseek-v4-flash-0731');
      expect(output).toContain('Context window: 1048576');
    } finally {
      await catalogServer.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('discovers the default model when reusing an existing API key', async () => {
    const home = makeHome();
    const catalogServer = await startCatalogServer({
      data: [{
        id: 'qwen3.8-27b-nvfp4',
        supported_endpoints: ['/v1/messages'],
        capabilities: {
          supports: {
            reasoning_effort_by_endpoint: { '/messages': ['low', 'medium', 'xhigh'] },
          },
        },
      }],
    }, 'Bearer cpx_existing_qwen');
    try {
      writeFileSync(join(home, 'settings.json'), JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://old.example/api',
          ANTHROPIC_API_KEY: 'cpx_existing_qwen',
        },
      }), 'utf8');

      const output = runShellInstallerWithInput(
        home,
        '\n\n\n',
        { prodBaseUrl: catalogServer.baseUrl },
        true,
      );
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('cpx_existing_qwen');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('qwen3.8-27b-nvfp4');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('qwen3.8-27b-nvfp4');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('qwen3.8-27b-nvfp4');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('Qwen 3.8 27B NVFP4 (Primary)');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('Qwen 3.8 27B NVFP4 (Background)');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe('Qwen 3.8 27B NVFP4');
      expect(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('256000');
      expect(output).toContain('Context window: 256000');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort');
      expect(output).toContain('Reusing existing API key from ');
      expect(output).toContain(`Default Opus model discovered from ${catalogServer.baseUrl}/v1/models: qwen3.8-27b-nvfp4`);
    } finally {
      await catalogServer.close();
      rmSync(home, { recursive: true, force: true });
    }
  });


  it('shrinks the written context window when the catalog row declares a hard cap', async () => {
    const home = makeHome();
    const catalogServer = await startCatalogServer({
      data: [{
        id: 'deepseek-v4-flash-0731',
        supported_endpoints: [{ path: '/messages', protocol: 'anthropic-messages' }],
        capabilities: {
          supports: {
            reasoning_effort_by_endpoint: { '/messages': ['low', 'medium', 'high', 'xhigh', 'max'] },
          },
        },
        max_model_len: 500000,
      }],
    }, 'Bearer cpx_capped');
    try {
      const output = runShellInstallerWithInput(
        home,
        '\ncpx_capped\n\n',
        { prodBaseUrl: catalogServer.baseUrl },
        true,
      );
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('500000');
      expect(output).toContain('Context window: 500000');
    } finally {
      await catalogServer.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('writes Claude Code settings and backs up existing settings', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'settings.json'), '{"env":{"OLD":"1"}}\n', 'utf8');

      const output = runShellInstallerWithInput(home, '\ncpx_claude_test\n\n');
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings).toEqual({
        env: {
          ANTHROPIC_BASE_URL: 'https://ai.example.invalid/api',
          ANTHROPIC_AUTH_TOKEN: 'cpx_claude_test',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-flash-0731',
          ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'DeepSeek V4 Flash (Primary)',
          ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION: 'Primary model for coding, reasoning, and agentic tasks',
          ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: 'effort,xhigh_effort,max_effort',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash-0731',
          ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'DeepSeek V4 Flash (Background)',
          ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION: 'Background and lightweight tasks through ai-proxy-hub',
          ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: 'effort,xhigh_effort,max_effort',
          ANTHROPIC_CUSTOM_MODEL_OPTION: 'qwen3.8-27b-nvfp4',
          ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Qwen 3.8 27B NVFP4',
          ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: 'Direct custom model option through ai-proxy-hub',
          ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: 'effort,xhigh_effort',
          CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-v4-flash-0731',
          API_TIMEOUT_MS: '900000',
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
        },
        model: 'opus',
        availableModels: ['deepseek-v4-flash-0731', 'qwen3.8-27b-nvfp4'],
      });
      expect(readdirSync(home).some((name) => name.startsWith('settings.json.backup.'))).toBe(true);
      expect(output).toContain('Using newly entered API key.');
      expect(output).toContain('Selected endpoint: production (https://ai.example.invalid/api)');
      expect(output).toContain('Could not discover allowed Claude Code models; using fallback defaults: Opus=deepseek-v4-flash-0731, Haiku=deepseek-v4-flash-0731, Custom=qwen3.8-27b-nvfp4');
      expect(output).toContain('Selected Opus model: deepseek-v4-flash-0731');
      expect(output).toContain('Context window: 1048576');
      expect(output).toContain('Claude Code setup complete.');
      expect(output).toContain('Settings backup: ');
      expect(output).toContain('claude auth status --text');
      expect(output).toContain(`Reply exactly: ${CLAUDE_CODE_SMOKE_OK}`);
      expect(output).toContain('claude                        # start Claude Code with ai-proxy-hub');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reuses an existing Claude Code API key when the prompt is left blank', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'settings.json'), JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://old.example/api',
          ANTHROPIC_API_KEY: 'cpx_existing_claude',
        },
      }), 'utf8');

      const output = runShellInstallerWithInput(home, '\n\n\n');
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://ai.example.invalid/api');
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('cpx_existing_claude');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('qwen3.8-27b-nvfp4');
      expect(output).toContain('Existing ai-proxy-hub API key found in ');
      expect(output).toContain('Press Enter without typing a new key to keep using it.');
      expect(output).toContain('New ai-proxy-hub API key (optional): ');
      expect(output).toContain('Reusing existing API key from ');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reuses existing ANTHROPIC_AUTH_TOKEN settings when the prompt is left blank', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'settings.json'), JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://old.example/api',
          ANTHROPIC_AUTH_TOKEN: 'cpx_legacy_claude',
        },
      }), 'utf8');

      const output = runShellInstallerWithInput(home, '\n\n\n');
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('cpx_legacy_claude');
      expect(settings.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(output).toContain('Reusing existing API key from ');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('writes the preview endpoint when selected', () => {
    const home = makeHome();
    try {
      const output = runShellInstallerWithInput(home, '2\ncpx_preview_claude\n\n');
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://ai-preview.example.invalid/api');
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('cpx_preview_claude');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('qwen3.8-27b-nvfp4');
      expect(output).toContain('Selected endpoint: preview (https://ai-preview.example.invalid/api)');
      expect(output).toContain('Selected Opus model: deepseek-v4-flash-0731');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('allows a custom model override', () => {
    const home = makeHome();
    try {
      const output = runShellInstallerWithInput(home, '2\ncpx_custom_claude\ncustom-qwen\n');
      const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

      expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://ai-preview.example.invalid/api');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('custom-qwen');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe('effort,xhigh_effort');
      expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash-0731');
      expect(settings.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('qwen3.8-27b-nvfp4');
      expect(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('custom-qwen (Primary)');
      expect(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
      expect(output).toContain('Selected Opus model: custom-qwen');
      expect(output).toContain('Context window: 1048576');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('renders Windows installer with token reuse and Claude Code settings', () => {
    const script = getClaudeCodePowerShellInstaller();

    expect(script).toContain('$ProdBaseUrl = "https://ai.example.invalid/api"');
    expect(script).toContain('$PreviewBaseUrl = "https://ai-preview.example.invalid/api"');
    expect(script).toContain('$ProdOpusModel = "deepseek-v4-flash-0731"');
    expect(script).toContain('$ProdHaikuModel = "deepseek-v4-flash-0731"');
    expect(script).toContain('$ProdCustomModel = "qwen3.8-27b-nvfp4"');
    expect(script).toContain('$PreviewOpusModel = "deepseek-v4-flash-0731"');
    expect(script).toContain('Choose [1-2, default 1]');
    expect(script).toContain('Invoke-RestMethod -Method Get -Uri "$BaseUrl/v1/models"');
    expect(script).toContain('Default Opus model discovered from $HubBaseUrl/v1/models: $OpusModel');
    expect(script).toContain('Claude Code primary model [$OpusModel]');
    expect(script).toContain('Existing ai-proxy-hub API key found in $SettingsFile');
    expect(script).toContain('Press Enter without typing a new key to keep using it.');
    expect(script).toContain('New ai-proxy-hub API key (optional)');
    expect(script).toContain('ANTHROPIC_BASE_URL = $HubBaseUrl');
    expect(script).toContain('ANTHROPIC_AUTH_TOKEN = $ApiKey');
    expect(script).toContain('ANTHROPIC_DEFAULT_OPUS_MODEL = $OpusModel');
    expect(script).toContain('ANTHROPIC_DEFAULT_HAIKU_MODEL = $HaikuModel');
    expect(script).toContain("$ContextWindows['deepseek-v4-flash-0731'] = 1048576");
    expect(script).toContain("$ContextWindows['qwen3.8-27b-nvfp4'] = 256000");
    expect(script).toContain('$UnlistedContextWindow = 1048576');
    expect(script).toContain("$DisplayNames['deepseek-v4-flash-0731'] = \"DeepSeek V4 Flash\"");
    expect(script).toContain('function Get-ModelDisplayName {');
    expect(script).toContain('ANTHROPIC_DEFAULT_OPUS_MODEL_NAME = "$(Get-ModelDisplayName -ModelId $OpusModel) (Primary)"');
    expect(script).toContain('API_TIMEOUT_MS = "900000"');
    expect(script).toContain('CLAUDE_CODE_MAX_CONTEXT_TOKENS = [string]$OpusContextWindow');
    expect(script).toContain('Write-Host "Context window: $OpusContextWindow"');
    expect(script).toContain('Claude Code setup complete.');
    expect(script).toContain('claude auth status --text');
  });

  it('does not create a settings file when no API key is available', () => {
    const home = makeHome();
    try {
      expect(() => runShellInstallerWithInput(home, '\n\n\n')).toThrow();
      expect(existsSync(join(home, 'settings.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps embedded helpers as plaintext source', () => {
    for (const script of [getClaudeCodeShellInstaller(), getClaudeCodePowerShellInstaller()]) {
      expect(script).not.toContain('FromBase64String');
      expect(script).not.toContain('-EncodedCommand');
      expect(script).not.toContain('certutil');
      // Any long Base64 run on one line would be an obfuscated payload.
      expect(script.split('\n').some((line) => /[A-Za-z0-9+/]{120,}={0,2}/.test(line))).toBe(false);
    }
    const shellScript = getClaudeCodeShellInstaller();
    expect(shellScript).toContain('python3 -c \'\nimport json');
    expect(getClaudeCodePowerShellInstaller()).toContain('ConvertFrom-Json');
  });

  it('uses the shared smoke success token in both installer footers', () => {
    expect(CLAUDE_CODE_SMOKE_OK).toBe('CLAUDE_CODE_OK');
    for (const script of [getClaudeCodeShellInstaller(), getClaudeCodePowerShellInstaller()]) {
      expect(script).toContain(`Reply exactly: ${CLAUDE_CODE_SMOKE_OK}`);
      expect(script).not.toContain('CLAUDE_SMOKE_OK');
    }
  });
});
