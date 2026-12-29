import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const platforms = { darwin: 'macOS', win32: 'Windows' };
const platform = platforms[process.platform];
const windows = process.platform === 'win32';
const evidence = process.env.HUB_NATIVE_DEVICE_EVIDENCE;
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Native lifecycle tests require a disposable GitHub-hosted VM');
assert.ok(platform && evidence, 'Expected macOS or Windows and HUB_NATIVE_DEVICE_EVIDENCE');
assert.ok(!existsSync(evidence), 'Device evidence must be new');

const home = homedir();
const engineDir = join(home, '.rinca', 'engine');
assert.ok(!existsSync(engineDir), 'Expected no existing Engine installation');
const work = mkdtempSync(join(tmpdir(), 'rinca-engine-native-'));
const hubData = join(work, 'hub');
const binDir = join(hubData, 'hub-engine-daemon');
mkdirSync(binDir, { recursive: true });
const installer = join(work, `enroll.${windows ? 'ps1' : 'sh'}`);
const env = { ...process.env };
if (windows) {
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'psmodulepath') delete env[name];
  }
}
const output = { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 };
let hub, origin, token, enrollmentId, phase = 'setup', deadline = Infinity;

function redact(text) {
  return token ? text.replaceAll(token, '[redacted]') : text;
}
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { ...output, env, timeout: 180_000, ...options });
  if (result.status !== 0) throw Error(`${program}: ${result.error?.message ?? result.status ?? result.signal}\n${redact((result.stdout + result.stderr).slice(-2500))}`);
  return result.stdout;
}
async function json(route, { method = 'GET', body, timeout = 18_000 } = {}) {
  const headers = { 'X-CSRF-Token': 'trusted-lan' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw Error(`${method} ${route}: HTTP ${res.status} ${redact((await res.text()).slice(0, 400))}`);
  return res.status === 204 ? null : res.json();
}
async function waitFor(label, check, limit = 60_000) {
  const end = Math.min(Date.now() + limit, deadline);
  let last;
  while (Date.now() < end) {
    try { return await check(); } catch (error) { last = error; }
    await sleep(500);
  }
  throw Error(`Timed out waiting for ${label}: ${last?.message ?? last}`);
}
function verifyService() {
  if (windows) {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $name = 'Rinca-Engine-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $task = Get-ScheduledTask -TaskName $name -ErrorAction Stop
      if ($task.State -ne 'Running') { throw "Task state: $($task.State)" }
      $exec = $task.Actions[0].Execute
      if ((Split-Path $exec -Leaf) -notmatch '^hub-engine-daemon-[a-f0-9]{64}-tray\\.exe$') { throw "Unexpected action: $exec" }
      Add-Type 'using System; using System.Runtime.InteropServices; public static class W { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); }'
      if ([W]::FindWindow('RincaEngineTray', $null) -eq [IntPtr]::Zero) { throw 'RincaEngineTray window not ready' }
    `]);
    return;
  }
  const out = run('launchctl', ['print', `gui/${process.getuid()}/org.rinca.hub-engine-daemon`]);
  assert.match(out, /state = running/);
}
function cleanupService() {
  if (windows) {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $name = 'Rinca-Engine-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    `], { env });
  } else {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/org.rinca.hub-engine-daemon`], { env });
    rmSync(join(home, 'Library', 'LaunchAgents', 'org.rinca.hub-engine-daemon.plist'), { force: true });
  }
  rmSync(engineDir, { recursive: true, force: true });
}

try {
  const goos = windows ? 'windows' : 'darwin';
  const goarch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const binary = join(binDir, `hub-engine-daemon-${goos}-${goarch}${windows ? '.exe' : ''}`);
  if (windows) {
    run('bash', ['internal/wintray/build.sh', binary, 'hub-engine-daemon'], { cwd: root, env: { ...env, GOOS: goos, GOARCH: goarch } });
  } else {
    run('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', binary, './cmd/hub-engine-daemon'], { cwd: root, env: { ...env, CGO_ENABLED: '0', GOOS: goos, GOARCH: goarch } });
  }
  deadline = Date.now() + 240_000;

  const hubSource = `const { createRuntimeServer } = require('./dist/server.js'); require('./dist/hardwareMonitor.js').startHardwareMonitorSampler(); createRuntimeServer().listen(0, '127.0.0.1', function () { process.send(this.address().port) });`;
  hub = spawn(process.execPath, ['--eval', hubSource], {
    cwd: join(root, 'server'), stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...env, NODE_ENV: 'production', TRUSTED_LAN_MODE: '1', AI_PROXY_HUB_DATA_DIR: hubData },
  });
  const port = await Promise.race([
    once(hub, 'message').then(([p]) => p),
    once(hub, 'exit').then(([code]) => { throw Error(`Hub exited (${code})`); }),
    sleep(20_000, null, { ref: false }).then(() => { throw Error('Hub did not bind loopback'); }),
  ]);
  origin = `http://127.0.0.1:${port}`;

  phase = 'enroll';
  const created = await json('/admin/api/engine/enrollments', { method: 'POST', body: {} });
  enrollmentId = created.id;
  token = /TOKEN=([A-Za-z0-9_-]{22})\b/.exec(created.command)?.[1];
  assert.ok(token, 'Expected 22-char Engine enrollment token');

  const scriptRes = await fetch(`${origin}/engine/enroll.${windows ? 'ps1' : 'sh'}`, { signal: AbortSignal.timeout(18_000) });
  assert.equal(scriptRes.status, 200);
  writeFileSync(installer, await scriptRes.text(), { mode: 0o600 });

  const installEnv = { ...env, TOKEN: token, HUB_ENGINE_MONITOR_ONLY: '1' };
  if (windows) run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer], { env: installEnv });
  else run('bash', [installer], { env: installEnv });

  phase = 'verify';
  await waitFor('native Engine service', verifyService, 30_000);
  await waitFor('Engine device enrolled and reporting telemetry', async () => {
    const snap = await json('/admin/api/engine/enrollments');
    const row = (snap.enrollments ?? []).find(e => e.id === enrollmentId);
    assert.ok(row && row.usedAt, `Engine enrollment not redeemed yet: ${JSON.stringify(row)}`);
    const hw = await json('/admin/api/hardware/status?scope=fleet');
    const fresh = (hw.targets ?? []).find(t => t.availability === 'fresh');
    assert.ok(fresh, `No fresh hardware telemetry target yet: ${JSON.stringify(hw.targets)}`);
    return fresh;
  }, 60_000);

  phase = 'uninstall';
  await json(`/admin/api/engine/enrollments/${enrollmentId}`, { method: 'DELETE' });
  cleanupService();
  assert.ok(!existsSync(engineDir), 'Engine directory survived cleanup');

  writeFileSync(evidence, JSON.stringify({ surface: 'engine', mode: 'off', platform, arch: process.arch, enrollmentId, verifiedAt: new Date().toISOString() }, null, 2));
  console.log(`Native Engine auth-off test passed on ${platform} (${process.arch}).`);
} catch (error) {
  console.error(`Native Engine auth-off failed during ${phase}: ${error.message}`);
  process.exitCode = 1;
} finally {
  cleanupService();
  if (hub && hub.exitCode === null) { hub.kill('SIGTERM'); await once(hub, 'exit').catch(() => {}); }
  rmSync(work, { recursive: true, force: true });
}
