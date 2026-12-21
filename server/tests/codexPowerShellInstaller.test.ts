import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { getCodexPowerShellInstaller } from '../src/codexInstaller';

const powerShell = process.env.PWSH_BIN || 'pwsh';
const probe = spawnSync(powerShell, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8' });
if (process.env.PWSH_BIN && (probe.error || probe.status !== 0)) {
  throw new Error(`Cannot execute PWSH_BIN: ${probe.error?.message || probe.stderr}`);
}
const runtimeAvailable = !probe.error && probe.status === 0;

function parseToml(path: string): any {
  return JSON.parse(execFileSync('python3', ['-c',
    'import json,sys,tomllib; print(json.dumps(tomllib.loads(open(sys.argv[1], encoding="utf-8").read())))', path], { encoding: 'utf8' }));
}

// The real interpreter runs the whole installer, including its native Python
// invocation and filesystem operations. Only prompts and profile paths differ
// from an interactive install; no real user configuration is touched.
function runInstaller(
  home: string, choice: string, mode = 'Standard', key = 'test-only-token', shortcuts = '1',
  env: Record<string, string> = {},
): string {
  const installer = join(home, 'installer.ps1');
  const scenario = join(home, 'scenario.json');
  const harness = join(home, 'harness.ps1');
  writeFileSync(installer, getCodexPowerShellInstaller());
  writeFileSync(scenario, JSON.stringify({ home, choice, mode, key, shortcuts, ...env }));
  writeFileSync(harness, `
param([string]$InstallerPath, [string]$ScenarioPath)
$ErrorActionPreference = "Stop"
$Scenario = Get-Content -Raw -LiteralPath $ScenarioPath | ConvertFrom-Json
$PSNativeCommandArgumentPassing = $Scenario.mode
$env:CODEX_HOME = $Scenario.home
if ($Scenario.path) { $env:PATH = $Scenario.path }
# A plain string cannot carry note properties; the installer reads the object.
$PROFILE = [pscustomobject]@{ CurrentUserCurrentHost = (Join-Path $Scenario.home "shell/profile.ps1") }
$script:Answers = New-Object 'Collections.Generic.Queue[string]'
$script:Answers.Enqueue($Scenario.key)
$script:Answers.Enqueue($Scenario.choice)
$script:Answers.Enqueue($Scenario.shortcuts)
function Read-Host {
  param([string]$Prompt, [switch]$AsSecureString)
  $Answer = $script:Answers.Dequeue()
  if ($AsSecureString) {
    $Secure = New-Object Security.SecureString
    foreach ($Character in $Answer.ToCharArray()) { $Secure.AppendChar($Character) }
    return $Secure
  }
  return $Answer
}
Invoke-Expression ([IO.File]::ReadAllText($InstallerPath))
`);
  return execFileSync(powerShell, ['-NoProfile', '-File', harness, installer, scenario], {
    encoding: 'utf8', timeout: 30_000,
  });
}

describe.skipIf(!runtimeAvailable)('PowerShell installer runtime (requires pwsh or PWSH_BIN)', () => {
  // A 60s budget like the siblings below: a runner's pwsh cold start alone
  // can eat the vitest default of 5s.
  it.each(['absent', 'empty'])('installs shortcuts into an %s shell profile', { timeout: 60_000 }, (state) => {
    const home = mkdtempSync(join(tmpdir(), 'hub-pwsh-'));
    try {
      const profile = join(home, 'shell', 'profile.ps1');
      if (state === 'empty') {
        mkdirSync(join(home, 'shell'));
        writeFileSync(profile, '');
      }
      expect(runInstaller(home, '4')).toContain('Installation complete.');
      const text = readFileSync(profile, 'utf8');
      for (const name of ['codex-bl', 'codex-bl-pre', 'codex-bl-local']) {
        expect(text).toContain(`function ${name} {`);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('preserves a literal bracketed profile path and deduplicates shortcuts on reinstall', { timeout: 60_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'hub-pwsh-'));
    const home = join(root, "O'Brien 中文 [literal]");
    try {
      mkdirSync(join(home, 'shell'), { recursive: true });
      const profile = join(home, 'shell', 'profile.ps1');
      const original = '# Existing user settings\n$KeepSetting = "unchanged"\n';
      writeFileSync(profile, original);
      writeFileSync(join(home, 'config.toml'), 'model = "keep-model"\n');
      runInstaller(home, '4', 'Legacy');
      const after = readFileSync(profile, 'utf8');
      expect(after.startsWith(original)).toBe(true);
      const main = readFileSync(join(home, 'config.toml'), 'utf8');
      expect(runInstaller(home, '4', 'Legacy', '')).toContain('Reusing existing API key');
      expect(readFileSync(profile, 'utf8')).toBe(after);
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(main);
      expect(readFileSync(join(home, 'bl.token'), 'utf8')).toBe('test-only-token');
      expect(parseToml(join(home, 'config.toml')).model).toBe('keep-model');
      for (const name of ['codex-bl', 'codex-bl-pre', 'codex-bl-local']) {
        expect(after.split(`function ${name} {`)).toHaveLength(2);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('stops before changing any file when Python is missing from PATH', { timeout: 60_000 }, () => {
    const home = mkdtempSync(join(tmpdir(), 'hub-pwsh-'));
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "keep"\n');
      // The installer's stderr is the thrown error; assert the diagnostic text.
      let failure = '';
      try { runInstaller(home, '4', 'Legacy', 'test-only-token', '2', { path: '/nonexistent' }); }
      catch (error: any) { failure = String(error.stderr || error.message); }
      expect(failure).toContain('not found on PATH');
      expect(failure).toContain('No files were changed.');
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "keep"\n');
      expect([existsSync(join(home, 'bl.token')), existsSync(join(home, 'shell'))]).toEqual([false, false]);
      // A normal run must not need a catalog directory that was never created.
      expect(runInstaller(home, '4', 'Legacy', 'test-only-token', '2')).toContain('Installation complete.');
      expect(parseToml(join(home, 'config.toml')).model_providers.bl.base_url).toBe('https://ai.example.invalid/api/v1');
      expect(existsSync(join(home, 'model-catalogs'))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(['Standard', 'Legacy'])('preserves default selection on blank input in %s mode', (mode) => {
    const home = mkdtempSync(join(tmpdir(), 'hub-pwsh-'));
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "keep-model"\nmodel_provider = "keep-provider"\n');
      expect(runInstaller(home, '', mode, 'test-only-token', '2')).toContain('Default selection unchanged.');
      const config = parseToml(join(home, 'config.toml'));
      expect(config.model).toBe('keep-model');
      expect(config.model_provider).toBe('keep-provider');
      expect(existsSync(join(home, 'shell', 'profile.ps1'))).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it.each(['1', '2', '3', '4'])('generates the requested profile defaults for choice %s', (choice) => {
    const home = mkdtempSync(join(tmpdir(), 'hub-pwsh-'));
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "keep-model"\n[mcp_servers.keep]\ncommand = "keep"\n');
      runInstaller(home, choice, 'Legacy', 'test-only-token', '2');
      const main = parseToml(join(home, 'config.toml'));
      expect(main.model).toBe(choice === '4' ? 'keep-model' : choice === '3' ? 'qwen3.8-flash-next' : 'gpt-6.1-sol');
      expect(main.mcp_servers.keep.command).toBe('keep');
      for (const name of ['bl', 'bl-preview', 'bl-local']) {
        const profile = parseToml(join(home, `${name}.config.toml`));
        expect(profile.model).toBe(name === 'bl-local' ? 'qwen3.8-flash-next' : 'gpt-6.1-sol');
        expect(profile.model_context_window).toBe(name === 'bl-local' ? 262144 : 272000);
        expect(profile.model_reasoning_effort).toBe(name === 'bl-local' ? 'xhigh' : 'medium');
        expect(profile.model_catalog_json).toBeUndefined();
        expect(parseToml(join(home, 'config.toml')).model_providers[name].model_catalog_url)
          .toBe(`${parseToml(join(home, 'config.toml')).model_providers[name].base_url}/models`);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
