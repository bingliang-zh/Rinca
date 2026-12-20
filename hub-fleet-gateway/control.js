'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const YAML = require('./app/node_modules/yaml');
const { ensureDeviceCredential } = require('./app/index');
const dir = path.join(os.homedir(), '.hub-fleet-gateway');
const serviceLabel = 'com.ai-proxy-hub.fleet-gateway';
const serviceTool = path.join(dir, 'app', 'service-install.js');
const updater = path.join(dir, 'app', 'upgrade.js');

/**
 * Stop/start the Gateway user service for the shared updater, through the service
 * tool the same Hub published (gateway/service-install.js), so the definition is
 * rewritten with the current interpreter and PATH on every update.
 */
function serviceHookScript() {
  const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
  const node = quote(process.execPath);
  const tool = quote(serviceTool);
  return `#!/bin/sh\nset -eu\nnode=${node}\ntool=${tool}\ncase "$1" in\n`
    + `  stop) [ -f "$tool" ] && "$node" "$tool" stop || true ;;\n`
    + `  start) "$node" "$tool" install >/dev/null; "$node" "$tool" start ;;\n`
    + `esac\n`;
}

/**
 * Install the staged tree's dependencies before it is swapped in. The updater keeps
 * the existing node_modules, so this only has to reconcile it with the new
 * package.json; doing it against the staged tree means a dependency that cannot
 * install leaves the running Gateway untouched.
 */
function prepareHookScript() {
  const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
  // npm comes from the service PATH that the rewritten service definition sets, so
  // an update works the same whichever interpreter started it.
  return `#!/bin/sh\nset -eu\ncommand -v npm >/dev/null || { echo 'npm is required to update the Gateway dependencies.' >&2; exit 1; }\ncd "$1/app"\nnpm install --omit=dev --ignore-scripts --no-package-lock --cache ${quote(path.join(dir, 'npm-cache'))}\n`;
}

const configFile = path.join(dir, 'config.yaml');
const credentialsFile = path.join(dir, 'credentials.yaml');
const load = async file => { try { return await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
function origin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Invalid Hub URL');
  return url.origin;
}
async function write(file, data) {
  const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try { await fs.writeFile(temp, data, { mode: 0o600, flag: 'wx' }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
async function reload() {
  try {
    const info = JSON.parse(await fs.readFile(path.join(dir, 'service-status.json'), 'utf8'));
    if (!Number.isSafeInteger(info.pid) || info.pid <= 1 || Date.now() - info.time > 5000) throw Error('stale');
    const command = execFileSync('ps', ['-p', String(info.pid), '-o', 'command='], { encoding: 'utf8' });
    if (!command.includes(path.join(dir, 'service.js'))) throw Error('unexpected process');
    process.kill(info.pid, 'SIGHUP');
    console.log('Gateway configuration reloaded.');
    return true;
  } catch { console.log('Gateway is not running; changes apply when it starts.'); return false; }
}
async function run() {
  const [action, raw, option, extra] = process.argv.slice(2);
  if (extra || (option && (action !== 'enroll' || option !== '--configure-pi'))) throw Error('Invalid Gateway option');
  if (!['enroll', 'unenroll', 'upgrade'].includes(action) || (action !== 'upgrade' && !raw)) throw Error('Usage: hub-fleet-gateway enroll|unenroll <hub-url> | upgrade [--origin <hub-url>]');
  const doc = YAML.parseDocument(await load(configFile));
  if (doc.errors.length) throw doc.errors[0];
  const data = doc.toJS() || {};
  if (!Array.isArray(data.hubs)) throw Error('Invalid Gateway configuration');
  if (action === 'upgrade') {
    // One shared updater applies the layout a Hub publishes (gateway/upgrade.js):
    // it downloads the manifest and archive, verifies them, swaps the whole tree
    // and restarts the service through the hook generated here. The installer
    // script is no longer re-downloaded and run, so an interrupted update leaves
    // the previous Gateway installed and running. The upgrade waits for the new
    // service to re-pair the Hub it is upgrading from: an update that leaves the
    // service running but never connected has applied a layout the device
    // cannot use, so require the connection before declaring success (the
    // updater's final {"connected": [...]} line then always carries that Hub).
    const candidates = raw ? [origin(raw)] : data.hubs.map(h => origin(typeof h === 'string' ? h : h.url));
    if (!existsSync(updater) || !existsSync(serviceTool)) throw Error('This Gateway predates the packaged updater; reinstall it with the Hub connect script.');
    for (const candidate of candidates) {
      try {
        const response = await fetch(`${candidate}/downloads/fleet-gateway/manifest.json`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        await response.json();
      } catch { console.error(`Gateway download is unavailable from ${candidate}.`); continue; }
      const hook = path.join(dir, `.service-hook-${crypto.randomBytes(6).toString('hex')}.sh`);
      const prepare = path.join(dir, `.prepare-hook-${crypto.randomBytes(6).toString('hex')}.sh`);
      await write(hook, serviceHookScript());
      await write(prepare, prepareHookScript());
      try {
        console.log(`Updating Gateway from ${candidate}.`);
        // `fetch` downloads and verifies the manifest, archive and tool set, and
        // `update` then re-runs itself from those tool copies, so an installation
        // whose updater is older than the Hub still applies the published layout
        // with matching code.
        const downloaded = spawnSync(process.execPath, [updater, 'fetch', '--hub', candidate, dir], { stdio: 'inherit' });
        if (downloaded.error) throw downloaded.error;
        if (downloaded.status !== 0) throw Error(`Gateway download from ${candidate} failed.`);
        const result = spawnSync(process.execPath, [updater, 'update', '--hub', candidate,
          '--service-hook', hook, '--prepare', prepare, '--expect-connected', dir], { stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw Error(`Gateway update from ${candidate} failed.`);
        return;
      } catch (error) {
        console.error(error.message);
      } finally {
        await fs.rm(hook, { force: true });
        await fs.rm(prepare, { force: true });
      }
    }
    throw Error('No Hub is available to upgrade Gateway.');
  }
  const url = origin(raw);
  if (action === 'enroll') {
    // stdin carries the one-time enrollment token; with --configure-pi a
    // second line carries the separate Hub API key for Pi (spec 63). The
    // token is never retained after the device token is issued.
    let input = ''; for await (const chunk of process.stdin) input += chunk;
    const lineBreak = input.indexOf('\n');
    const enrollmentToken = lineBreak === -1 ? input : input.slice(0, lineBreak);
    const piKey = lineBreak === -1 ? '' : input.slice(lineBreak + 1);
    await ensureDeviceCredential(dir, url, enrollmentToken.trim());
    if (!data.hubs.some(h => origin(typeof h === 'string' ? h : h.url) === url)) {
      doc.get('hubs').add(url); await write(configFile, doc.toString());
    }
    if (!await reload()) throw Error(`Configured ${url}, but Gateway is not running; start it with hub-fleet-gateway start.`);
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      let connected = false;
      try {
        const state = JSON.parse(await fs.readFile(path.join(dir, 'service-status.json'), 'utf8'));
        connected = Date.now() - state.time < 5000 && state.connected.includes(url);
      } catch {}
      if (!connected) continue;
      console.log(`Connected to ${url}.`);
      if (option) {
        // Pi's Hub API key is a separate credential collected independently
        // of the enrollment token (spec 61 "Optional local Pi provider setup").
        if (!piKey.trim()) console.error('No Hub API key was supplied; local Pi configuration was skipped.');
        else {
          try { await require('./app/pi-provider').configurePi(url, piKey); }
          catch (error) {
            console.error(`Fleet is connected, but local Pi setup did not complete: ${error.code === 'MODULE_NOT_FOUND' ? 'upgrade Gateway first.' : error.message}`);
            process.exitCode = 1;
          }
        }
      }
      return;
    }
    throw Error(`Configured ${url}, but connection was not confirmed; Gateway will keep retrying.`);
  } else {
    const credsDoc = YAML.parseDocument((await load(credentialsFile)) || '{}');
    if (credsDoc.errors.length) throw credsDoc.errors[0];
    const creds = credsDoc.toJS() || {};
    if (!creds || typeof creds !== 'object' || Array.isArray(creds)) throw Error('Invalid Gateway credentials');
    if (creds[url]) {
      try {
        const response = await fetch(`${url}/api/fleet/device/unenroll`, { method: 'POST', headers: { Authorization: `Bearer ${creds[url]}` }, redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        console.log(`Unenrolled from ${url}.`);
      } catch { console.error(`Could not unenroll from ${url}; removing local connection.`); }
    }
    const seq = doc.get('hubs');
    for (let i = seq.items.length - 1; i >= 0; i--) { const item = seq.items[i].toJSON(); if (origin(typeof item === 'string' ? item : item.url) === url) seq.delete(i); }
    await write(configFile, doc.toString());
    if (creds[url]) { credsDoc.delete(url); await write(credentialsFile, credsDoc.toString()); }
    await reload(); console.log(`Unenrolled ${url} locally.`);
  }
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
