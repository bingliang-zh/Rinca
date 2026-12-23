import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixtures = join(root, 'deploy/tests/fixtures/compat-lab');
const platforms = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };
const platform = platforms[process.platform];
const windows = process.platform === 'win32';
const evidence = process.env.HUB_NATIVE_DEVICE_EVIDENCE;
const bundled = process.env.HUB_NATIVE_GATEWAY_BIN_DIR;
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Native lifecycle tests require a disposable GitHub-hosted VM');
assert.ok(platform && evidence && bundled, 'Expected a supported OS, evidence path and published Gateway binaries');
assert.ok(!existsSync(evidence), 'Device evidence must be new');

const home = homedir();
const models = join(home, '.pi', 'agent', 'models.json');
const gateway = join(home, '.hub-fleet-gateway');
assert.ok(!existsSync(models) && !existsSync(gateway), 'Expected a fresh Pi configuration and no existing Gateway');
const work = mkdtempSync(join(tmpdir(), 'rinca-native-'));
const installer = join(work, `connect.${windows ? 'ps1' : 'sh'}`);
const cwd = join(work, 'cwd');
const env = { ...process.env };
// The runner starts this harness from PowerShell 7, but the served connector
// must run in Windows PowerShell 5.1. Let 5.1 rebuild its native module path
// instead of attempting to load PowerShell 7 modules such as Set-Acl.
if (windows) {
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'psmodulepath') delete env[name];
  }
}
const output = { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 };
let hub, model, origin, token, apiKey, phase = 'setup', ranInstaller = false;
let answerRequests = 0, wroteModels = false;
let deadline = Infinity;

function redact(text) {
  for (const secret of [token, apiKey, token && Buffer.from(token).toString('base64')]) {
    if (secret) text = text.replaceAll(secret, '[redacted]');
  }
  return text;
}
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { ...output, env, timeout: 180_000, ...options });
  if (result.status !== 0) throw Error(`${program}: ${result.error?.message ?? result.status ?? result.signal}\n${redact((result.stdout + result.stderr).slice(-2500))}`);
  return result.stdout;
}
async function request(route, { method = 'GET', body, auth = true, timeout = 18_000 } = {}) {
  const headers = { 'X-CSRF-Token': 'trusted-lan' };
  if (auth && apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const operation = `${method} ${route.split('?')[0]}`;
  let response;
  try {
    // Let the Hub report its RPC outcome first, including cold Pi starts.
    response = await fetch(`${origin}${route}`, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  } catch (error) { throw Error(`${operation}: ${error.message}`); }
  if (!response.ok) throw Error(`${operation}: HTTP ${response.status} ${redact((await response.text()).slice(0, 400))}`);
  return response;
}
async function json(route, options) { return (await request(route, options)).json(); }
async function waitFor(label, check, timeout = 45_000) {
  const until = Math.min(deadline, Date.now() + timeout);
  let last;
  do {
    try { return await check(); } catch (error) { last = error; }
    await sleep(500);
  } while (Date.now() < until);
  throw Error(`${label}: ${last?.message}`);
}
function connect(uninstall = false) {
  if (windows) {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer];
    if (uninstall) args.push('--uninstall');
    run('powershell.exe', args, { env: { ...env, HUB_FLEET_GATEWAY_ASSUME_CONSOLE: '1' }, input: `${cwd}\r\nN\r\n` });
  } else if (uninstall) {
    run('bash', [installer, '--uninstall']);
  } else {
    run('python3', [join(fixtures, 'run-native-connector.py'), installer, cwd]);
  }
}
function verifyService() {
  if (windows) {
    run('powershell.exe', ['-NoProfile', '-Command', `
      $tasks = @(Get-ScheduledTask -TaskName 'HubFleetGateway-*' -ErrorAction Stop)
      if ($tasks.Count -ne 1 -or $tasks[0].State -ne 'Running') {
        $tasks | ForEach-Object {
          $info = $_ | Get-ScheduledTaskInfo
          Write-Output ("Task state={0}; result=0x{1:x}; lastRun={2:o}" -f $_.State, $info.LastTaskResult, $info.LastRunTime)
        }
        Write-Output ("Runner session={0}; Gateway processes={1}" -f (Get-Process -Id $PID).SessionId, @(Get-Process 'hub-fleet-gateway*' -ErrorAction SilentlyContinue).Count)
        exit 1
      }
    `]);
  } else if (process.platform === 'darwin') {
    assert.match(run('launchctl', ['print', `gui/${process.getuid()}/com.ai-proxy-hub.fleet-gateway`]), /state = running/);
  } else {
    run('systemctl', ['--user', 'is-active', '--quiet', 'hub-fleet-gateway.service']);
  }
}
function chatFixture() {
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { messages, model: selected } = JSON.parse(body);
      assert.equal(selected, 'fixture');
      assert.ok(messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Native Fleet smoke test')));
      answerRequests++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, end] of [[{ role: 'assistant', content: 'hello world' }, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1,
          model: 'fixture', choices: [{ index: 0, delta, finish_reason: end }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch { res.writeHead(400).end(); }
  });
}

try {
  mkdirSync(cwd);
  if (process.platform === 'linux') {
    run('sudo', ['loginctl', 'enable-linger', run('id', ['-un']).trim()]);
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
    await waitFor('systemd user manager', () => run('systemctl', ['--user', 'show-environment']));
  } else if (process.platform === 'darwin') {
    run('launchctl', ['print', `gui/${process.getuid()}`]);
  }
  model = chatFixture();
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  mkdirSync(dirname(models), { recursive: true });
  writeFileSync(models, JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture', name: 'Fixture', supportsUsageInStreaming: false }] } } }), { flag: 'wx', mode: 0o600 });
  wroteModels = true;
  deadline = Date.now() + 300_000;

  // Bind the real runtime router (incl. device WebSocket) to loopback so the
  // auth-off lab is never exposed to other hosts. Startup policy is covered
  // separately by the deployment mode matrix.
  const hubSource = `require('./dist/server.js').createRuntimeServer().listen(0, '127.0.0.1', function () { process.send(this.address().port) });`;
  hub = spawn(process.execPath, ['--eval', hubSource], { cwd: join(root, 'server'), stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...env, NODE_ENV: 'production', TRUSTED_LAN_MODE: '1', AI_PROXY_HUB_DATA_DIR: join(work, 'hub'), HUB_FLEET_GATEWAY_BUNDLED_DIR: bundled } });
  const port = await Promise.race([
    once(hub, 'message').then(([port]) => port), once(hub, 'exit').then(([code]) => { throw Error(`Hub exited (${code})`); }),
    sleep(20_000, null, { ref: false }).then(() => { throw Error('Hub did not bind loopback'); }),
  ]);
  origin = `http://127.0.0.1:${port}`;
  const { key } = await json('/admin/api/keys', { method: 'POST', body: { name: 'Native Fleet smoke' } });
  assert.ok(key);
  apiKey = key;
  const enrollment = await json('/api/fleet/enrollments', { method: 'POST', body: {} });
  assert.match(enrollment.token, /^[A-Za-z0-9_-]{43}$/);
  token = enrollment.token;
  const connector = windows ? '/connect.ps1' : '/connect.sh';
  writeFileSync(installer, await (await request(`${connector}?token=${token}`, { auth: false })).text(), { mode: 0o600 });

  phase = 'install';
  ranInstaller = true;
  connect();
  await waitFor('native Gateway service', verifyService, 25_000);
  const device = await waitFor('enrolled device online', async () => {
    const { enrollments } = await json('/api/fleet/enrollments');
    const redeemed = enrollments.find(row => row.id === enrollment.id);
    assert.ok(redeemed?.usedAt && redeemed.deviceId, 'one-time enrollment was not redeemed');
    const { devices } = await json('/api/fleet/devices');
    assert.equal(devices.length, 1);
    const [device] = devices;
    assert.equal(device.id, redeemed.deviceId);
    assert.equal(device.platform, platform);
    assert.equal(device.online, true);
    return device;
  });

  phase = 'Pi hello world';
  const sessions = `/api/fleet/devices/${encodeURIComponent(device.id)}/sessions`;
  const { id } = await json(sessions, { method: 'POST', body: {}, timeout: 48_000 });
  assert.ok(typeof id === 'string' && id);
  const session = `${sessions}/${encodeURIComponent(id)}`;
  // Creation starts Pi. Poll the idempotent snapshot instead of making
  // a model mutation or resending a prompt while a cold ConPTY is attaching.
  await waitFor('Pi worker ready', async () => assert.ok((await json(session)).pi), 75_000);
  await request(`${session}/model`, { method: 'POST', body: { provider: 'fixture', model: 'fixture' } });
  await request(`${session}/prompt`, { method: 'POST', body: { message: 'Native Fleet smoke test: say hello world.' } });
  await waitFor('Pi assistant reply', async () => {
    const { messages, streaming, temporary } = await json(session);
    assert.equal(temporary, false, 'Pi has not persisted the conversation yet');
    assert.ok(!streaming && messages.some(m => m.role === 'assistant' && m.text === 'hello world'));
    assert.ok(answerRequests > 0, 'Pi did not call the fixture model');
  });
  // close is only valid for a temporary session, before the first reply.
  await request(session, { method: 'DELETE' });

  phase = 'uninstall';
  writeFileSync(installer, await (await request(connector, { auth: false })).text());
  connect(true);
  if (windows) {
    run('powershell.exe', ['-NoProfile', '-Command', `
      if (Get-ScheduledTask -TaskName 'HubFleetGateway-*' -ErrorAction SilentlyContinue) { throw 'Gateway task survived uninstall' }
      if (Get-Process 'hub-fleet-gateway*' -ErrorAction SilentlyContinue) { throw 'Gateway process survived uninstall' }
    `]);
  }
  assert.ok(!existsSync(gateway), 'Gateway state survived uninstall');
  await waitFor('Hub device retirement', async () => assert.deepEqual((await json('/api/fleet/devices')).devices, []));
  assert.ok(Date.now() <= deadline, 'Native suite exceeded its wall-clock budget');
  mkdirSync(dirname(resolve(evidence)), { recursive: true });
  writeFileSync(evidence, JSON.stringify({ platform, enrolled: true, nativeService: true, reply: 'hello world', retired: true }), { flag: 'wx' });
  console.log(`${platform}: Fleet enrollment, native service, Pi hello world, and uninstall passed`);
} catch (error) {
  console.error(`${platform} native Fleet ${phase}: ${redact(error.message)}`);
  process.exitCode = 1;
  if (ranInstaller && origin && existsSync(gateway)) {
    try {
      const connector = windows ? '/connect.ps1' : '/connect.sh';
      writeFileSync(installer, await (await request(connector, { auth: false })).text());
      connect(true);
    } catch (cleanupError) {
      console.error(`Native Fleet uninstall during cleanup: ${redact(cleanupError.message)}`);
    }
  }
} finally {
  hub?.kill();
  if (hub && hub.exitCode === null && hub.signalCode === null) {
    await Promise.race([once(hub, 'exit'), sleep(3000, null, { ref: false })]);
  }
  model?.closeAllConnections();
  model?.close();
  if (wroteModels) rmSync(models, { force: true });
  try { rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
  catch (error) {
    console.error(`Native Fleet scratch cleanup: ${error.message}`);
    process.exitCode = 1;
  }
}
