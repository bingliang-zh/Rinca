import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { getCodexPowerShellInstaller, getCodexShellInstaller } from '../../../server/src/codexInstaller';
import { defaultCodexModel } from '../../../server/src/codexSetup';

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'codex install-'));
}

function runShellInstallerWithInput(
  home: string,
  input: string,
  options: Parameters<typeof getCodexShellInstaller>[0] = {},
): string {
  const script = join(home, 'install.sh');
  writeFileSync(script, getCodexShellInstaller(options), 'utf8');
  const env = { ...process.env, CODEX_HOME: home };
  return execFileSync('/bin/sh', [script], {
    input,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function parseToml(path: string): any {
  return JSON.parse(execFileSync('python3', ['-c',
    'import json,sys,tomllib; print(json.dumps(tomllib.loads(open(sys.argv[1]).read())))', path], { encoding: 'utf8' }));
}

// The PowerShell script must embed its Python helper as readable source.
function embeddedProgram(script: string): string {
  const match = /\$ConfigProgram = @'\r?\n([\s\S]*?)\r?\n'@\r?\n/.exec(script);
  if (!match) throw new Error('PowerShell installer has no literal config program');
  return match[1];
}

describe('Codex installer assets', () => {
  it('uses profile-specific defaults independent of catalog order', () => {
    expect(defaultCodexModel().slug).toBe('gpt-6.1-sol');
    expect(defaultCodexModel('bl-preview').slug).toBe('gpt-6.1-sol');
    expect(defaultCodexModel('bl-local').slug).toBe('qwen3.8-flash-next');
  });

  it('configures Codex to discover models through the authenticated API', () => {
    const home = makeHome();
    try {
      const output = runShellInstallerWithInput(home, 'cpx_preset\n4\n1\n', { prodBaseUrl: 'https://catalog.invalid/api/v1' });
      const config = readFileSync(join(home, 'bl.config.toml'), 'utf8');
      const previewConfig = readFileSync(join(home, 'bl-preview.config.toml'), 'utf8');
      const defaultModel = defaultCodexModel();

      expect(config).not.toContain('model_catalog_json');
      expect(config).toContain('model = "' + defaultModel.slug + '"');
      expect(config).toContain('model_context_window = ' + defaultModel.context_window);
      expect(config).toContain('model_provider = "bl"');
      expect(parseToml(join(home, 'config.toml')).model_providers.bl.base_url).toBe('https://catalog.invalid/api/v1');
      expect(parseToml(join(home, 'config.toml')).model_providers.bl.model_catalog_url).toBe('https://catalog.invalid/api/v1/models');
      expect(parseToml(join(home, 'config.toml')).model_providers.bl.wire_api).toBe('responses');
      expect(config).toContain('model_reasoning_effort = "medium"');
      expect(config).toContain('model_reasoning_summary = "none"');
      expect(config).not.toContain('model_supports_reasoning_summaries');

      expect(previewConfig).toContain('model = "' + defaultModel.slug + '"');
      expect(previewConfig).toContain('model_provider = "bl-preview"');
      expect(previewConfig).not.toContain('model_catalog_json');
      expect(previewConfig).toContain('model_context_window = ' + defaultModel.context_window);
      expect(previewConfig).toContain('model_reasoning_effort = "medium"');
      expect(previewConfig).not.toContain('model_supports_reasoning_summaries');

      expect(existsSync(join(home, 'model-catalogs', 'bl.json'))).toBe(false);
      expect(output).not.toContain('Wrote the preset Codex model catalog');
      expect(output).toContain('Your API key:');
      expect(output).not.toContain('ai-proxy-hub API key:');
      expect(getCodexShellInstaller()).toContain('exec 3<>/dev/tty');
      expect(getCodexShellInstaller()).toContain('IFS= read -r "$1" <&3');
      expect(parseToml(join(home, 'config.toml')).model_providers['bl-preview'].model_catalog_url)
        .toBe('https://ai-preview.example.invalid/api/v1/models');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('creates a missing CODEX_HOME directory', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'install.sh'), getCodexShellInstaller());
      execFileSync('/bin/sh', [join(home, 'install.sh')], {
        input: 'key\n4\n2\n', env: { ...process.env, CODEX_HOME: join(home, 'absent') }, encoding: 'utf8',
      });
      expect(parseToml(join(home, 'absent', 'config.toml')).model_providers.bl).toBeDefined();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('enables live standalone search in both profiles (spec 29)', () => {
    const home = makeHome();
    try {
      runShellInstallerWithInput(home, 'web_search_test\n4\n2\n', { prodBaseUrl: 'https://catalog.invalid/api/v1' });
      for (const file of ['bl.config.toml', 'bl-preview.config.toml']) {
        const config = readFileSync(join(home, file), 'utf8');
        expect(config).toMatch(/^web_search\s*=\s*"live"$/m);
        expect(config).toContain('[features]\nstandalone_web_search = true');
        expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain('supports_standalone_web_search');
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });


  it('writes named profiles and uses bl as the default when selected', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n', 'utf8');
      const output = runShellInstallerWithInput(home, 'cpx_test_token\n1\n2\n');
      const blConfig = readFileSync(join(home, 'bl.config.toml'), 'utf8');
      const previewConfig = readFileSync(join(home, 'bl-preview.config.toml'), 'utf8');
      const defaultConfig = readFileSync(join(home, 'config.toml'), 'utf8');

      expect(readFileSync(join(home, 'bl.token'), 'utf8')).toBe('cpx_test_token');
      expect(blConfig).toContain('model_provider = "bl"');
      expect(previewConfig).toContain('model_provider = "bl-preview"');
      expect(defaultConfig).toContain('model_provider = "bl"');
      expect(blConfig).not.toContain('model_catalog_json');
      expect(previewConfig).not.toContain('model_catalog_json');
      expect(readdirSync(home).some((name) => name.startsWith('config.toml.backup.'))).toBe(true);
      expect(output).toContain('Installed profiles: bl, bl-preview, bl-local');
      expect(output).toContain('Installation complete.');
      expect(output).toContain('Default config now uses: bl (production)');
      expect(output).toContain('codex --no-daemon --profile bl');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reuses an existing API key when the prompt is left blank', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'bl.token'), 'cpx_existing_token', 'utf8');
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n', 'utf8');

      const output = runShellInstallerWithInput(home, '\n4\n2\n');

      expect(readFileSync(join(home, 'bl.token'), 'utf8')).toBe('cpx_existing_token');
      expect(readFileSync(join(home, 'bl.config.toml'), 'utf8')).toContain('model_provider = "bl"');
      expect(output).toContain('Existing API key found at ');
      expect(output).toContain('Reusing existing API key from ');
      expect(output).toContain('Installation complete.');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('sets bl-preview as the default when selected', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n', 'utf8');
      const output = runShellInstallerWithInput(home, 'cpx_test_token\n2\n2\n');
      const config = readFileSync(join(home, 'config.toml'), 'utf8');

      expect(config).toContain('model_provider = "bl-preview"');
      expect(config).toContain('https://ai-preview.example.invalid/api/v1');
      expect(output).toContain('Default config now uses: bl-preview (preview self-host)');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([undefined, 'https://local-provider.example.invalid/api/v1'])('sets bl-local with runtime URL %s', url => {
    const home = makeHome();
    vi.stubEnv('CODEX_LOCAL_BASE_URL', url);
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n', 'utf8');
      const output = runShellInstallerWithInput(home, 'cpx_test_token\n3\n2\n');
      const config = readFileSync(join(home, 'config.toml'), 'utf8');

      expect(config).toContain('model_provider = "bl-local"');
      if (url) expect(parseToml(join(home, 'config.toml')).model_providers['bl-local'].base_url).toBe(url);
      expect(output).toContain('Default config now uses: bl-local (Matrix local self-host)');
      expect(parseToml(join(home, 'bl-local.config.toml')).model_provider).toBe('bl-local');
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('registers shared providers without changing default selection', () => {
    const home = makeHome();
    try {
      const original = 'model = "old"\n\n[mcp_servers.example]\ncommand = "keep"\n';
      writeFileSync(join(home, 'config.toml'), original);
      const output = runShellInstallerWithInput(home, 'cpx_test_token\n4\n2\n');
      const main = parseToml(join(home, 'config.toml'));
      expect(main.model).toBe('old');
      expect(main.mcp_servers.example.command).toBe('keep');
      expect(main.model_providers.bl.base_url).toBe('https://ai.example.invalid/api/v1');
      expect(main.model_providers['bl-preview'].base_url).toBe('https://ai-preview.example.invalid/api/v1');
      expect(parseToml(join(home, 'bl.config.toml')).model_providers).toBeUndefined();
      expect(output).toContain('Default selection unchanged.');
      const after = readFileSync(join(home, 'config.toml'), 'utf8');
      runShellInstallerWithInput(home, '\n4\n2\n');
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(after);
      expect(readdirSync(home).filter((name) => name.startsWith('config.toml.backup.'))).toHaveLength(1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(['1', '2', '3'])('preserves unrelated settings when selecting default %s', (choice) => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), '"model" = "old" # previous\nmodel_catalog_json = "/stale/bl.json"\nprofile = "other"\nnotes = """line one\n[not_a_table]\nline three"""\n[features]\nkeep_feature = false\nstandalone_web_search = false\n[mcp_servers.example]\ncommand = "keep"\n');
      runShellInstallerWithInput(home, `key\n${choice}\n2\n`);
      const main = parseToml(join(home, 'config.toml'));
      const expectedProvider = choice === '1' ? 'bl' : choice === '2' ? 'bl-preview' : 'bl-local';
      expect(main.model_provider).toBe(expectedProvider);
      expect(main.model).toBe(choice === '3' ? 'qwen3.8-flash-next' : 'gpt-6.1-sol');
      expect(main.model_catalog_json).toBeUndefined();
      for (const provider of ['bl', 'bl-preview', 'bl-local']) {
        const profile = parseToml(join(home, `${provider}.config.toml`));
        expect(profile.model).toBe(provider === 'bl-local' ? 'qwen3.8-flash-next' : 'gpt-6.1-sol');
        expect(profile.model_context_window).toBe(provider === 'bl-local' ? 262144 : 272000);
        expect(profile.model_reasoning_effort).toBe(provider === 'bl-local' ? 'xhigh' : 'medium');
        expect(profile.model_catalog_json).toBeUndefined();
        expect(main.model_providers[provider].model_catalog_url).toBe(`${main.model_providers[provider].base_url}/models`);
      }
      expect(main.profile).toBeUndefined();
      expect(main.mcp_servers.example.command).toBe('keep');
      expect(main.notes).toContain('[not_a_table]');
      expect(main.features).toEqual({ keep_feature: false, standalone_web_search: true });
      expect(main.web_search).toBe('live');
      expect(Object.keys(main.model_providers)).toEqual(['bl', 'bl-preview', 'bl-local']);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each([
    '[model_providers."bl"]\nname = "custom"\nbase_url = "https://custom.invalid"\n',
    'model_providers = { bl = { name = "custom", base_url = "https://custom.invalid" } }\n',
    'model_providers.bl.name = "custom"\nmodel_providers.bl.base_url = "https://custom.invalid"\n',
  ])('preserves existing providers in valid TOML representations', (original) => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), original);
      const output = runShellInstallerWithInput(home, 'key\n4\n2\n');
      const main = parseToml(join(home, 'config.toml'));
      expect(main.model_providers.bl).toEqual({
        name: 'custom', base_url: 'https://custom.invalid', model_catalog_url: 'https://custom.invalid/models',
      });
      expect(main.model_providers['bl-preview']).toBeDefined();
      expect(output).toContain('Preserved existing provider');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('refuses invalid TOML before changing existing files', () => {
    const home = makeHome();
    try {
      const original = 'model = "broken\n';
      writeFileSync(join(home, 'config.toml'), original);
      writeFileSync(join(home, 'bl.token'), 'existing');
      writeFileSync(join(home, 'bl.config.toml'), 'model = "custom"\n');
      expect(() => runShellInstallerWithInput(home, 'replacement\n4\n2\n')).toThrow();
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(original);
      expect(readFileSync(join(home, 'bl.token'), 'utf8')).toBe('existing');
      expect(readFileSync(join(home, 'bl.config.toml'), 'utf8')).toBe('model = "custom"\n');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('escapes special paths and backs up existing profiles without collisions', () => {
    const root = makeHome();
    const home = join(root, `space ' quote " back\\slash`);
    mkdirSync(home);
    try {
      const original = 'model = "custom"\n';
      writeFileSync(join(home, 'bl.config.toml'), original);
      runShellInstallerWithInput(home, 'key\n4\n2\n');
      const main = parseToml(join(home, 'config.toml'));
      expect(main.model_providers.bl.auth.args).toEqual([join(home, 'bl.token')]);
      expect(parseToml(join(home, 'bl.config.toml')).model_catalog_json).toBeUndefined();
      const backups = readdirSync(home).filter((name) => name.startsWith('bl.config.toml.backup.'));
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(home, backups[0]), 'utf8')).toBe(original);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('installs idempotent Bash and Zsh shortcut aliases by default', () => {
    const home = makeHome();
    const originalHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const output = runShellInstallerWithInput(home, 'cpx_shortcuts\n4\n\n');
      const zshrc = readFileSync(join(home, '.zshrc'), 'utf8');

      expect(zshrc).toContain('alias codex-bl="codex --no-daemon --profile bl --yolo"');
      expect(zshrc).toContain('alias codex-bl-pre="codex --no-daemon --profile bl-preview --yolo"');
      expect(zshrc).toContain('alias codex-bl-local="codex --no-daemon --profile bl-local --yolo"');
      expect(output).toContain('codex-bl                      # production shortcut');
      expect(output).toContain('codex-bl-pre                  # preview shortcut');
      expect(output).toContain('codex-bl-local                # Matrix local shortcut');

      runShellInstallerWithInput(home, '\n4\n\n');
      const updatedZshrc = readFileSync(join(home, '.zshrc'), 'utf8');
      expect(updatedZshrc.match(/alias codex-bl=/g)).toHaveLength(1);
      expect(updatedZshrc.match(/alias codex-bl-pre=/g)).toHaveLength(1);
      expect(updatedZshrc.match(/alias codex-bl-local=/g)).toHaveLength(1);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('preserves file permissions and retains collision-safe profile backups', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n');
      chmodSync(join(home, 'config.toml'), 0o640);
      writeFileSync(join(home, 'bl.config.toml'), 'model = "first"\n');
      chmodSync(join(home, 'bl.config.toml'), 0o640);
      runShellInstallerWithInput(home, 'key\n4\n2\n');
      writeFileSync(join(home, 'bl.config.toml'), 'model = "second"\n');
      runShellInstallerWithInput(home, '\n4\n2\n');
      const backups = readdirSync(home).filter((name) => name.startsWith('bl.config.toml.backup.'));
      expect(backups).toHaveLength(2);
      expect(backups.map((name) => readFileSync(join(home, name), 'utf8')).sort()).toEqual([
        'model = "first"\n', 'model = "second"\n',
      ]);
      expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o640);
      expect(statSync(join(home, 'bl.config.toml')).mode & 0o777).toBe(0o640);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('fails before changing files when Python with tomllib is unavailable', () => {
    const home = makeHome();
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n');
      const script = join(home, 'install.sh');
      writeFileSync(script, getCodexShellInstaller());
      let failure = '';
      try {
        execFileSync('/bin/sh', [script], {
          input: 'key\n4\n2\n', env: { ...process.env, CODEX_HOME: home, PATH: '/nonexistent' },
        });
      } catch (error: any) { failure = String(error.stderr || error.message); }
      expect(failure).toContain('not found on PATH');
      expect(failure).toContain('No files were changed.');
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "old"\n');
      expect(existsSync(join(home, 'bl.token'))).toBe(false);
      expect(existsSync(join(home, 'model-catalogs'))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(['1', '2', '3'])('executes the Windows config program for default %s with escaped token auth paths', (choice) => {
    const root = makeHome();
    const home = join(root, "O'Brien [test]");
    mkdirSync(home);
    try {
      const program = embeddedProgram(getCodexPowerShellInstaller());
      writeFileSync(join(home, 'config.toml'), 'model = "old"\n[plugins.example]\nenabled = true\n');
      execFileSync('python3', ['-', 'apply', home, choice], { input: program });
      const config = parseToml(join(home, 'config.toml'));
      expect(config.model_provider).toBe(choice === '1' ? 'bl' : choice === '2' ? 'bl-preview' : 'bl-local');
      expect(config.model).toBe(choice === '3' ? 'qwen3.8-flash-next' : 'gpt-6.1-sol');
      expect(config.model_context_window).toBe(choice === '3' ? 262144 : 272000);
      expect(parseToml(join(home, 'bl-local.config.toml')).model).toBe('qwen3.8-flash-next');
      expect(config.plugins.example.enabled).toBe(true);
      expect(config.model_providers.bl.auth.command).toBe('powershell');
      expect(config.model_providers.bl.auth.args[2]).toBe(`Get-Content -Raw -LiteralPath '${join(home, 'bl.token').replace(/'/g, "''")}'`);
      expect(parseToml(join(home, 'bl-preview.config.toml')).model_providers).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('renders a Windows installer that enables remote model discovery', () => {
    const script = getCodexPowerShellInstaller();

    expect(script).toContain('Join-Path $HOME ".codex"');
    expect(script).not.toContain('FromBase64String');
    expect(script).not.toContain('$CatalogDir');
    expect(script).toContain('New-Item -ItemType Directory -Force -Path $CodexHome');
    // Only a line starting with '@ closes the single-quoted literal.
    expect(embeddedProgram(script).split('\n').some((line) => line.startsWith("'@"))).toBe(false);
    expect(script).toContain('Existing API key found at $TokenFile');
    expect(script).toContain('$KeyPrompt = "Your API key"');
    expect(script).toContain('$KeyPrompt = "Your API key (optional)"');
    expect(script).not.toContain('ai-proxy-hub API key');
    expect(script).toContain('Press Enter without typing a new key to keep using it.');
    expect(script).toContain('Reusing existing API key from $TokenFile');
    expect(script).toContain('API key saved to $TokenFile');
    const program = embeddedProgram(script);
    expect(program).toContain('import copy, datetime, json');
    expect(program).toContain('"command": "powershell"');
    expect(script).toContain('Get-Content -Raw');
    expect(script).not.toContain('Wrote the preset Codex model catalog');
    expect(program).toContain('model_catalog_json');
    expect(program).toContain('model_catalog_url');
    expect(program).toContain('model_context_window');
    expect(program).toContain('model_reasoning_effort');
    expect(script).toContain('Installed profiles: bl, bl-preview, bl-local');
    expect(script).toContain('Choose [1-2] (default 1)');
    expect(script).toContain('function codex-bl { codex --no-daemon --profile bl --yolo @args }');
    expect(script).toContain('function codex-bl-pre { codex --no-daemon --profile bl-preview --yolo @args }');
    expect(script).toContain('function codex-bl-local { codex --no-daemon --profile bl-local --yolo @args }');
    expect(script).toContain('codex --no-daemon --profile bl');
    expect(script).toContain('codex-bl                      # production shortcut');
    expect(script).toContain('Installation complete.');
    // No runtime model-list download at install time; discovery stays in Codex.
    expect(script).not.toContain('Invoke-RestMethod');
    expect(script).not.toContain('Invoke-WebRequest');
    expect(script).not.toContain('Get-CodexCatalog');
  });
});
