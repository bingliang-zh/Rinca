'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const YAML = require('yaml');
const { ensureDeviceCredential } = require('./index');

const dir = process.platform === 'win32' ? require('./windows-state').windowsGatewayHome() : path.join(os.homedir(), '.hub-fleet-gateway');
const read = async (file, fallback) => { try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; } };
async function stop() {
  const pid = Number((await read(path.join(dir, 'gateway.pid'), '')).trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    if (command.includes(path.join(dir, 'app', 'cli.js')) && /\brun\b/.test(command)) {
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 30; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        try { process.kill(pid, 0); } catch { return; }
      }
      throw Error('Gateway did not stop');
    }
  } catch (error) { if (error.message === 'Gateway did not stop') throw error; }
}
async function setup(url, cwd, interactive = false) {
  const file = path.join(dir, 'config.yaml');
  const doc = YAML.parseDocument(await read(file, ''));
  if (doc.errors.length) throw doc.errors[0];
  const data = doc.toJS() || {};
  if (typeof data !== 'object' || Array.isArray(data) || (data.hubs !== undefined && !Array.isArray(data.hubs))) throw Error('Invalid Gateway configuration');
  const hubs = data.hubs || [];
  if (!hubs.some(hub => (typeof hub === 'string' ? hub : hub?.url) === url)) {
    if (!doc.has('hubs')) doc.set('hubs', []);
    doc.get('hubs').add(url);
  }
  if (!data.default_working_directory) doc.set('default_working_directory', cwd);
  // Enrollment credentials are the one-time enrollment token (stdin when
  // piped, prompted when interactive). The Hub API key is a separate
  // credential that only Pi provider setup consumes (spec 63).
  let enrollmentToken = '';
  if (interactive) {
    if (!process.stdin.isTTY) throw Error('An interactive terminal is required.');
    enrollmentToken = (await require('./pi-provider').readSecret(`Enrollment token for ${url} (empty reuses a valid device credential or joins an auth-off Hub): `)).trim();
  } else for await (const chunk of process.stdin) enrollmentToken += chunk;
  await ensureDeviceCredential(dir, url, enrollmentToken.trim());
  await fs.writeFile(file, doc.toString(), { mode: 0o600 });
  if (interactive) {
    const terminal = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (/^y(?:es)?$/i.test((await terminal.question('Configure this Hub for local Pi? [y/N] ')).trim())) {
        terminal.close();
        await require('./pi-provider').configurePi(url, await require('./pi-provider').readKey(url));
      }
    } catch (error) { console.error(`Local Pi setup failed; continuing with Gateway startup: ${error.message}`); }
    finally { terminal.close(); }
  }
}
async function uninstall() {
  if (process.platform === 'win32') require('./windows-state').verifyWindowsState(dir);
  else await stop();
  let secrets = {};
  try { secrets = YAML.parse(await read(path.join(dir, 'credentials.yaml'), '{}')) || {}; }
  catch { console.error('Could not read credentials; remote unregistration was skipped.'); }
  for (const [raw, token] of Object.entries(secrets)) {
    try {
      const url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== raw || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Invalid credential');
      const response = await fetch(`${url.origin}/api/fleet/device/unenroll`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      console.log(`Unregistered from ${url.origin}.`);
    } catch { console.error(`Could not unenroll from ${raw}; continuing.`); }
  }
  await fs.rm(dir, { recursive: true, force: true });
  console.log('Gateway directory removed. Pi and its packages were preserved.');
}
const [command, ...args] = process.argv.slice(2);
(command === 'setup-interactive' ? setup(args[0], args[1], true) : command === 'setup' ? setup(...args) : command === 'stop' ? stop() : command === 'uninstall' ? uninstall() : Promise.reject(Error('Unknown command')))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
