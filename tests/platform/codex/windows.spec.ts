import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CODEX_LOCAL_BASE_URL, CODEX_PREVIEW_BASE_URL, CODEX_PROD_BASE_URL,
  CODEX_LOCAL_PROFILE, CODEX_PREVIEW_PROFILE, CODEX_PROD_PROFILE,
  CODEX_TOKEN_FILE_NAME, defaultCodexModel,
} from '../../../server/src/codexSetup';
import { startCodexWindowsEnvironment, waitFor, type CodexWindowsEnvironment } from '../../../e2e/harness/codex-windows.js';

// End-to-end for the Codex manual's documented Windows install: a clean
// PowerShell container (the manual's exact `irm … | iex` route, served by the
// real hub) performs the full interactive install against the hub's anonymous
// download route, and every artifact the Windows flow promises must exist on
// disk afterwards: the private token file, the three shared providers with
// windows-native auth commands, the selected default profile, and the
// codex-bl shortcuts in the PowerShell profile. Reinstall idempotence and the
// missing-Python guard (no files changed) are re-checked on the same client.

const driverPath = fileURLToPath(new URL('./driver.ps1', import.meta.url));
const driverInContainer = '/opt/e2e/driver.ps1';
let env: CodexWindowsEnvironment;
let ownerKey = '';

async function runDriver(home: string, apiKey: string, defaultChoice = '1', shortcuts = '1') {
  return env.execOnClient(
    `pwsh -NoProfile -File ${driverInContainer} -HubBase '${env.clientBase}' `
    + `-ApiKey '${apiKey}' -DefaultChoice '${defaultChoice}' -ShortcutChoice '${shortcuts}' -CodexHome '${home}'`,
  );
}

/** Parse TOML inside the client container with its own python3. */
async function parseClientToml(path: string): Promise<any> {
  const result = await env.execOnClient(
    `python3 -c 'import json,sys,tomllib; print(json.dumps(tomllib.loads(open(sys.argv[1], encoding="utf-8").read())))' '${path}'`,
  );
  if (result.exitCode !== 0) throw Error(`parse ${path} failed: ${result.output}`);
  return JSON.parse(result.output);
}

beforeAll(async () => {
  env = await startCodexWindowsEnvironment();
  await env.execOnClient('mkdir -p /opt/e2e');
  await env.copyToClient(driverPath, driverInContainer);
  // The hub entrypoint bootstraps credentials and keys before serving; wait
  // for its health endpoint through the client's network before reading keys.
  ownerKey = (await waitFor(async () => {
    const health = await env.execOnClient(`curl -fsS ${env.clientBase}/health >/dev/null`);
    if (health.exitCode !== 0) throw Error('hub not healthy yet');
    return JSON.parse(await env.readHubFile('/tmp/keys.json')).owner as string;
  }, 'hub readiness and owner key')); 
}, 300_000);

afterAll(async () => { await env?.stop(); });

it('serves the anonymous Windows install script to a clean client over the documented route', async () => {
  // Exactly the URL the manual's Windows tab shows (origin + path).
  const response = await env.execOnClient(
    `curl -fsS ${env.clientBase}/downloads/codex/install.ps1 -o /tmp/install.ps1 && wc -c < /tmp/install.ps1`,
  );
  expect(response.exitCode).toBe(0);
  const script = await env.readClientFile('/tmp/install.ps1');
  expect(script).toContain('$CodexHome');
  expect(script).toContain(CODEX_TOKEN_FILE_NAME);
  expect(script).toContain('Read-Host');
  // The documented one-liner runs through the powershell.exe shim name too.
  const shim = await env.execOnClient(
    `powershell -NoProfile -Command "irm '${env.clientBase}/downloads/codex/install.ps1' | Out-String -Width 4096" | head -c 120`,
  );
  expect(shim.exitCode).toBe(0);
  expect(shim.output).toContain('$ErrorActionPreference');
});

it('completes the documented interactive Windows install end to end', async () => {
  const home = '/tmp/codex-home-e2e';
  const run = await runDriver(home, 'e2e-win-key-12345', '1', '1');
  expect(run.output).toContain('Installation complete.');
  expect(run.exitCode).toBe(0);

  // Token file holds the key the operator typed at the securestring prompt.
  expect((await env.readClientFile(`${home}/${CODEX_TOKEN_FILE_NAME}`)).trim()).toBe('e2e-win-key-12345');

  const config = await parseClientToml(`${home}/config.toml`);
  const expectedModel = defaultCodexModel(CODEX_PROD_PROFILE);
  expect(config.model).toBe(expectedModel.slug);
  expect(config.model_provider).toBe(CODEX_PROD_PROFILE);
  expect(Object.keys(config.model_providers).sort())
    .toEqual([CODEX_PROD_PROFILE, CODEX_PREVIEW_PROFILE, CODEX_LOCAL_PROFILE].sort());
  expect(config.model_providers[CODEX_PROD_PROFILE].base_url).toBe(CODEX_PROD_BASE_URL);
  expect(config.model_providers[CODEX_PREVIEW_PROFILE].base_url).toBe(CODEX_PREVIEW_BASE_URL);
  expect(config.model_providers[CODEX_LOCAL_PROFILE].base_url).toBe(CODEX_LOCAL_BASE_URL);
  expect(config.model_providers[CODEX_PROD_PROFILE].model_catalog_url)
    .toBe(`${CODEX_PROD_BASE_URL.replace(/\/+$/, '')}/models`);

  // Windows-native token auth: the stored command must be the powershell
  // Get-Content form, and it must actually return the key on this machine.
  const auth = config.model_providers[CODEX_PROD_PROFILE].auth;
  expect(auth.command).toBe('powershell');
  const authRun = await env.execOnClient(
    `${auth.command} ${auth.args.map((a: string) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`,
  );
  expect(authRun.exitCode).toBe(0);
  expect(authRun.output.trim()).toBe('e2e-win-key-12345');

  // Per-profile configs and the PowerShell shortcuts the manual advertises.
  for (const profile of [CODEX_PROD_PROFILE, CODEX_PREVIEW_PROFILE, CODEX_LOCAL_PROFILE]) {
    const profileConfig = await parseClientToml(`${home}/${profile}.config.toml`);
    expect(profileConfig.model_provider).toBe(profile);
    expect(profileConfig.web_search).toBe('live');
  }
  const profile = await env.readClientFile(`${home}/Documents/profile.ps1`);
  for (const alias of ['codex-bl', 'codex-bl-pre', 'codex-bl-local']) {
    expect(profile).toContain(`function ${alias} {`);
  }
});

it('reinstalling reuses the stored key and changes nothing on disk', async () => {
  const home = '/tmp/codex-home-e2e';
  const before = {
    config: await env.readClientFile(`${home}/config.toml`),
    token: await env.readClientFile(`${home}/${CODEX_TOKEN_FILE_NAME}`),
    profile: await env.readClientFile(`${home}/Documents/profile.ps1`),
  };
  const run = await runDriver(home, '<enter>', '4', '1');
  expect(run.output).toContain('Reusing existing API key');
  expect(run.output).toContain('Default selection unchanged.');
  expect(await env.readClientFile(`${home}/config.toml`)).toBe(before.config);
  expect(await env.readClientFile(`${home}/${CODEX_TOKEN_FILE_NAME}`)).toBe(before.token);
  const after = await env.readClientFile(`${home}/Documents/profile.ps1`);
  expect(after).toBe(before.profile);
  // Exactly one definition per shortcut even after two installs.
  for (const alias of ['codex-bl', 'codex-bl-pre', 'codex-bl-local']) {
    expect(after.split(`function ${alias} {`)).toHaveLength(2);
  }
});

it('preserves a user-edited config and backs it up when the default changes', async () => {
  const home = '/tmp/codex-home-edited';
  expect((await runDriver(home, 'e2e-win-key-12345', '4', '2')).output).toContain('Installation complete.');
  const original = await env.readClientFile(`${home}/config.toml`);
  await env.execOnClient(
    `python3 - <<'PY'\nimport pathlib\np = pathlib.Path('${home}/config.toml')\np.write_text(p.read_text() + '\\n# user note\\n[mcp_servers.keep]\\ncommand = "keep"\\n', encoding='utf-8')\nPY`,
  );
  // A no-op reinstall must leave the edited file byte-identical…
  expect((await runDriver(home, '<enter>', '4', '2')).exitCode).toBe(0);
  const untouched = await env.readClientFile(`${home}/config.toml`);
  expect(untouched).toContain('# user note');
  // …while changing the default rewrites it, backs it up, and keeps the
  // user's unrelated tables.
  const run = await runDriver(home, '<enter>', '2', '2');
  expect(run.output).toContain('Config backup:');
  const backups = await env.execOnClient(`ls ${home}/config.toml.backup.*`);
  expect(backups.exitCode).toBe(0);
  const config = await parseClientToml(`${home}/config.toml`);
  expect(config.mcp_servers.keep.command).toBe('keep');
  expect(config.model_provider).toBe(CODEX_PREVIEW_PROFILE);
  // The edited file also still parses and keeps every provider.
  expect(Object.keys(config.model_providers)).toHaveLength(3);
  expect(original).not.toContain('user note');
});

it('stops before changing any file when Python is missing from PATH', async () => {
  const home = '/tmp/codex-home-nopython';
  const pwsh = '/opt/microsoft/powershell/7/pwsh';
  const run = await env.execOnClient(
    `PATH=/nonexistent ${pwsh} -NoProfile -File ${driverInContainer} -HubBase '${env.clientBase}' `
    + `-ApiKey 'e2e-win-key-12345' -DefaultChoice '1' -ShortcutChoice '2' -CodexHome '${home}' 2>&1`,
  );
  expect(run.exitCode).not.toBe(0);
  expect(run.output).toContain('not found on PATH');
  expect(run.output).toContain('No files were changed.');
  const check = await env.execOnClient(`test -e ${home}/config.toml && echo exists || echo absent`);
  expect(check.output).toContain('absent');
});

it('serves the authenticated model catalog the installer registers for discovery', async () => {
  // Providers advertise <hub>/models as their live catalog. The trusted-LAN
  // Hub answers the key Codex injects from the token file, and rejects a
  // credential it does not recognise (the codex auth command above is the
  // only credential path on Windows installs).
  const bogus = await env.execOnClient(
    `curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer not-even-valid' ${env.clientBase}/api/v1/models`,
  );
  expect(bogus.output.trim()).toBe('401');
  const keyed = await env.execOnClient(
    `curl -fsS -H 'Authorization: Bearer ${ownerKey}' ${env.clientBase}/api/v1/models`,
  );
  expect(keyed.exitCode).toBe(0);
  const catalog = JSON.parse(keyed.output);
  expect(Array.isArray(catalog.data)).toBe(true);
});
