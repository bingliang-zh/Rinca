'use strict';

// Gateway program update executor, driven by the macOS/Linux connector, the
// Windows installer and `hub-fleet-gateway upgrade`. A Hub publishes one manifest and
// one gzip tar archive describing the whole Gateway layout; an installer
// downloads them into `<gateway dir>/pending` and this tool verifies and applies
// that layout, so one implementation brings up a fresh installation and updates
// an existing one on macOS, Linux and Windows.
//
//   update   [dir]                verify, swap, restart and commit the pending
//                                 download, rolling back when anything fails
//   fetch    --hub URL [dir]      download manifest, archive and tool set into
//                                 `<gateway dir>/pending` and verify them
//   expand   [dir]                expand the verified archive into `staged`
//   apply    [dir]                swap the staged tree in, keeping the previous
//                                 app tree in `app.previous`
//   commit   [dir]                drop everything saved for rollback
//   rollback [dir]                restore the saved tree
//
// CLI: node upgrade.js <command> [--hub <hub-url>] [--service-hook <file>]
//                    [--prepare <file>] [--expect-connected] [gateway-dir]
//
// `update` owns the ordering and the failure handling, and expects the pending
// download to be in place: callers run `fetch` first (or, when bootstrapping an
// installation whose updater predates the published layout, download the same
// three files themselves) and only then does anything touch the installation.
// Platform-specific service management is injected: `--service-hook <file>` is
// run as `<hook> stop` before the swap and `<hook> start` afterwards,
// `<hook> remove` when a first-time install has to be undone; `--prepare <file>`
// and `--pair-hook <file>` (a fresh install's dependency install and Hub pairing)
// run as `<hook> <staged-dir>` before anything is swapped.
//
// Steps re-run themselves from `pending/tools` whenever a downloaded tool set is
// present, so the code that applies a layout is always the copy the same Hub
// published with it. The `app/` tree is replaced as a unit (retaining its
// installed `node_modules`) and the files outside it are rewritten from the same
// archive, so a file an older layout left behind survives neither an upgrade nor
// a rollback.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// `fetch` deliberately needs nothing but this file and Node, so bootstrapping an
// installation can run the published `upgrade.js` on its own. Everything that
// interprets the published layout loads the layout module lazily, by which point
// the steps are already running from the tool copies that shipped with it.
let layout;
function fleetFleetGatewayLayout() {
  if (!layout) layout = require('./fleet-gateway-manifest');
  return layout;
}

function gatewayArchive() {
  return require('./archive');
}

const PENDING = 'pending';
const SAVED_PROGRAMS = 'gateway-programs';
const TOOLS = 'tools';
const STAGED = 'staged';
const PREVIOUS = 'app.previous';
const STATUS_FILE = 'service-status.json';

const pendingDirectory = dir => path.join(dir, PENDING);
const pendingManifest = dir => path.join(pendingDirectory(dir), 'manifest.json');
function pendingArchive(dir) {
  const values = JSON.parse(fs.readFileSync(pendingManifest(dir), 'utf8'));
  if (!values.archive || typeof values.archive.name !== 'string' || path.basename(values.archive.name) !== values.archive.name) {
    throw Error('The pending Gateway manifest publishes no archive');
  }
  return path.join(pendingDirectory(dir), values.archive.name);
}
const pendingTools = dir => path.join(pendingDirectory(dir), TOOLS);
const stagedDirectory = dir => path.join(dir, STAGED);

function gatewayDirectory(argument) {
  if (!argument) {
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA;
      if (!local || !path.isAbsolute(local)) throw Error('LOCALAPPDATA is required to locate Windows Gateway state.');
      return path.join(local, 'HubFleetGateway');
    }
    return path.join(os.homedir(), '.hub-fleet-gateway');
  }
  const dir = path.resolve(argument);
  if (!path.isAbsolute(dir)) throw Error(`Gateway directory must be an absolute path: ${argument}`);
  return dir;
}

function pendingPair(dir) {
  const manifestPath = pendingManifest(dir);
  if (!fs.existsSync(manifestPath)) throw Error(`No pending Gateway manifest in ${pendingDirectory(dir)}`);
  const archivePath = pendingArchive(dir);
  if (!fs.existsSync(archivePath)) throw Error(`The pending Gateway download is missing ${path.basename(archivePath)}`);
  if (!fs.existsSync(manifestPath) || !fs.existsSync(archivePath)) {
    throw Error(`No pending Gateway download in ${pendingDirectory(dir)}`);
  }
  return { manifestPath, archivePath };
}

function matches(entry, file) {
  if (!entry || !fs.existsSync(file)) return false;
  const stat = fs.statSync(file);
  return stat.isFile() && stat.size === entry.size && gatewayArchive().sha256(fs.readFileSync(file)) === entry.sha256;
}

/**
 * The steps after `fetch` must run from the tool copies that were downloaded with
 * the archive they are installing, never from an older installed copy that could
 * misread a new layout. Re-run this command from the pending copies when this
 * process is not one of them.
 */
/** The tool copies to run: the pending set the Hub just published, else ours. */
function toolDirectory(dir) {
  const tools = pendingTools(dir);
  return fs.existsSync(path.join(tools, 'upgrade.js')) ? tools : __dirname;
}

// Hook paths are resolved against this process's working directory, which the copy
// re-run from `pending/tools` does not share.
function resolveStepArguments(argv) {
  const fileOptions = new Set(['--service-hook', '--prepare', '--pair-hook']);
  return argv.map((argument, index) =>
    (fileOptions.has(argv[index - 1]) ? path.resolve(argument) : argument));
}

/**
 * A tool directory equals this process's copy when both are the same directory.
 * Compare canonical paths: on macOS the raw path can traverse a symlink (for
 * example `/var` -> `/private/var` from `os.tmpdir()`), so a string comparison
 * against the same directory's canonical `__dirname` would never match and the
 * re-run would spawn itself forever.
 */
function sameDirectory(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

function rerunWithPendingTools(dir, argv) {
  const tools = toolDirectory(dir);
  if (sameDirectory(tools, __dirname)) return false;
  const result = spawnSync(process.execPath, [path.join(tools, 'upgrade.js'), ...resolveStepArguments(argv)], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`Gateway update step failed (exit ${result.status}): ${argv.join(' ')}`);
  return true;
}

function hubOrigin(hubUrl) {
  if (!hubUrl) throw Error('A Hub URL is required (--hub <hub-url>)');
  let url;
  try { url = new URL(hubUrl); }
  catch { throw Error(`Invalid Hub URL: ${hubUrl}`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('Hub URL must be a plain http(s) origin');
  }
  return url.origin;
}

/** The one fixed Gateway download URL: everything else is named by the manifest. */
function gatewayManifestUrl(origin) {
  return `${origin}/downloads/fleet-gateway/manifest.json`;
}

function curlDownload(url, target) {
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const result = spawnSync(curl, ['-fsSL', '--max-time', '120', '-o', temporary, url], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fs.rmSync(temporary, { force: true });
    throw Error(`Download failed (exit ${result.status}): ${url}`);
  }
  fs.renameSync(temporary, target);
}

/** Download the published layout and verify it before anything is installed. */
function fetch(dir, options = {}) {
  const origin = hubOrigin(options.hubUrl);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = pendingDirectory(dir);
  fs.rmSync(pending, { recursive: true, force: true });
  fs.mkdirSync(pending, { recursive: false, mode: 0o700 });
  try {
    curlDownload(gatewayManifestUrl(origin), pendingManifest(dir));
    const values = JSON.parse(fs.readFileSync(pendingManifest(dir), 'utf8'));
    if (!values.archive || typeof values.archive.download !== 'string' || typeof values.archive.name !== 'string'
        || !Array.isArray(values.tools) || !values.tools.length) {
      throw Error(`Hub ${origin} publishes no Gateway archive or no update tools`);
    }
    curlDownload(`${origin}${values.archive.download}`, path.join(pending, values.archive.name));
    // The tool set is whatever the manifest lists, so a Hub can add an update tool
    // without this file having to know its name: `fetch` needs no layout module.
    const tools = path.join(pending, TOOLS);
    fs.mkdirSync(tools, { recursive: false, mode: 0o700 });
    for (const entry of values.tools) {
      if (!entry || typeof entry.name !== 'string' || typeof entry.download !== 'string'
          || path.basename(entry.name) !== entry.name) throw Error('Invalid Gateway update tool entry in the manifest');
      curlDownload(`${origin}${entry.download}`, path.join(tools, entry.name));
    }
    process.stdout.write(`${JSON.stringify({ hub: origin, revision: values.revision })}\n`);
  } catch (error) {
    fs.rmSync(pending, { recursive: true, force: true });
    throw error;
  }
}

/** Check the pending archive and the pending tool copies against the manifest. */
function verifyPending(dir) {
  const { manifestPath, archivePath } = pendingPair(dir);
  const { tools } = gatewayArchive().verifyDownload({ manifestPath, archivePath });
  const downloaded = pendingTools(dir);
  for (const entry of tools) {
    if (!matches(entry, path.join(downloaded, entry.name))) {
      throw Error(`Gateway update tool does not match the manifest: ${entry.name}`);
    }
  }
  return tools;
}

function expand(dir, argv) {
  if (rerunWithPendingTools(dir, argv)) return;
  verifyPending(dir);
  const staged = stagedDirectory(dir);
  fs.rmSync(staged, { recursive: true, force: true });
  // `archive.js` beside the executor expands the archive; the manifest names
  // everything else, so these two fixed names are the whole download contract.
  const helper = path.join(toolDirectory(dir), 'archive.js');
  if (!fs.existsSync(helper)) throw Error(`No Gateway archive tool in ${toolDirectory(dir)}`);
  const { manifestPath, archivePath } = pendingPair(dir);
  const result = spawnSync(process.execPath, [helper, manifestPath, archivePath, staged], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('Gateway archive expansion failed');
  // Dependencies are installed by npm, not shipped, so the installed tree's
  // node_modules moves into the staged tree now — before the prepare hook
  // reconciles it with the new package.json — instead of at swap time, when the
  // staged tree already has one. A rollback moves it back (see rollback).
  const retained = path.join(dir, 'app', 'node_modules');
  const stagedModules = path.join(staged, 'app', 'node_modules');
  if (fs.existsSync(retained) && !fs.existsSync(stagedModules)) fs.renameSync(retained, stagedModules);
  process.stdout.write(`${staged}\n`);
}

function runHook(file, label, args) {
  if (!file) return;
  const hook = path.resolve(file);
  if (!fs.existsSync(hook)) throw Error(`Gateway ${label} hook is missing: ${hook}`);
  const invocation = process.platform === 'win32'
    ? { command: 'cmd.exe', args: ['/d', '/s', '/c', hook, ...args] }
    : { command: '/bin/sh', args: [hook, ...args] };
  const result = spawnSync(invocation.command, invocation.args, { stdio: 'inherit', timeout: 600_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`Gateway ${label} failed (exit ${result.status})`);
}

function copyInto(source, target, mode) {
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.copyFileSync(source, temporary);
  if (process.platform !== 'win32' && mode !== undefined) fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, target);
}

/** Archive members the Gateway keeps outside `app/`: its programs and installers. */
function programMembers() {
  return fleetFleetGatewayLayout().FLEET_GATEWAY_ARCHIVE_MEMBERS.filter(member => member.installedDirectory !== 'app');
}

function apply(dir, argv) {
  if (rerunWithPendingTools(dir, argv)) return;
  const staged = stagedDirectory(dir);
  if (!fs.existsSync(staged)) throw Error(`No staged Gateway tree in ${dir}; run the expand step first`);
  if (fs.existsSync(path.join(dir, PREVIOUS))) throw Error(`Resolve the existing ${PREVIOUS} directory before updating Gateway`);
  const app = path.join(dir, 'app');
  const stagedApp = path.join(staged, 'app');
  if (fs.existsSync(app)) fs.renameSync(app, path.join(dir, PREVIOUS));
  fs.renameSync(stagedApp, app);
  // Files outside app/ are replaced in place, so keep the copies they displace
  // beside the saved app tree: a rollback restores the whole previous layout, not
  // just the tree the service's code lives in.
  const savedPrograms = path.join(dir, PREVIOUS, SAVED_PROGRAMS);
  for (const member of programMembers()) {
    const target = path.join(dir, member.installedDirectory, member.name);
    const source = path.join(staged, member.installedDirectory, member.name);
    if (!fs.existsSync(source)) continue;
    if (fs.existsSync(target)) {
      const saved = path.join(savedPrograms, member.installedDirectory, member.name);
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.copyFileSync(target, saved);
      fs.chmodSync(saved, fleetFleetGatewayLayout().fleetGatewayFileMode(member.name));
    }
    copyInto(source, target, fleetFleetGatewayLayout().fleetGatewayFileMode(member.name));
  }
  fs.rmSync(staged, { recursive: true, force: true });
}

function commit(dir, argv) {
  if (rerunWithPendingTools(dir, argv)) return;
  // The update is confirmed: the rollback copy, the download and the saved
  // program copies of the release it replaced are all dead weight now.
  fs.rmSync(path.join(dir, PREVIOUS), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'app', SAVED_PROGRAMS), { recursive: true, force: true });
  fs.rmSync(pendingDirectory(dir), { recursive: true, force: true });
  fs.rmSync(stagedDirectory(dir), { recursive: true, force: true });
}

function rollback(dir, argv) {
  if (rerunWithPendingTools(dir, argv)) return;
  const previous = path.join(dir, PREVIOUS);
  const app = path.join(dir, 'app');
  // Expansion moves the installed dependencies out of the live tree, so a
  // rollback has to hand them back to whichever tree it restores: the staged
  // tree when nothing was swapped yet, the saved previous tree when it was.
  const liveModules = path.join(app, 'node_modules');
  const stagedModules = path.join(stagedDirectory(dir), 'app', 'node_modules');
  const previousModules = path.join(previous, 'node_modules');
  if (!fs.existsSync(liveModules) && fs.existsSync(stagedModules) && fs.existsSync(app)) {
    fs.renameSync(stagedModules, liveModules);
  } else if (fs.existsSync(previous) && !fs.existsSync(previousModules) && fs.existsSync(liveModules)) {
    // The swap took the dependencies with it into the live tree; the restored
    // tree needs them to run at all.
    fs.renameSync(liveModules, previousModules);
  }
  if (fs.existsSync(previous)) {
    fs.rmSync(app, { recursive: true, force: true });
    fs.renameSync(previous, app);
    // The files outside app/ were replaced in place; apply() saved the copies they
    // displaced inside the app tree it moved aside. Restoring the pending
    // download's files instead would put the rejected release's programs back.
    const savedPrograms = path.join(app, SAVED_PROGRAMS);
    if (fs.existsSync(savedPrograms)) {
      for (const member of programMembers()) {
        const saved = path.join(savedPrograms, member.installedDirectory, member.name);
        if (!fs.existsSync(saved)) continue;
        fs.mkdirSync(path.join(dir, member.installedDirectory), { recursive: true });
        fs.copyFileSync(saved, path.join(dir, member.installedDirectory, member.name));
        fs.chmodSync(path.join(dir, member.installedDirectory, member.name), fleetFleetGatewayLayout().fleetGatewayFileMode(member.name));
      }
      fs.rmSync(savedPrograms, { recursive: true, force: true });
    }
  }
  // The download that failed is not worth keeping: a retry fetches a fresh one.
  fs.rmSync(stagedDirectory(dir), { recursive: true, force: true });
  fs.rmSync(pendingDirectory(dir), { recursive: true, force: true });
}

/** The hubs the running service reports connected, or null when it is not live. */
function connectedHubs(dir, { maxAgeMs = 10_000, notBefore = 0 } = {}) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dir, STATUS_FILE), 'utf8'));
    if (!Number.isSafeInteger(state.pid) || state.pid <= 1 || !Number.isFinite(state.time)) return null;
    // A status written before this start belongs to the previous service process.
    if (state.time < notBefore) return null;
    if (Date.now() - state.time > maxAgeMs) return null;
    process.kill(state.pid, 0);
    return Array.isArray(state.connected) ? state.connected : null;
  } catch { return null; }
}

function sleepSeconds(seconds) {
  const command = process.platform === 'win32' ? 'ping' : 'sleep';
  const args = process.platform === 'win32' ? ['-n', String(seconds), '127.0.0.1'] : [String(seconds)];
  spawnSync(command, args, { stdio: 'ignore', timeout: 30_000 });
}

/**
 * The whole update sequence, so every platform shares one ordering and one
 * failure story: verify or download, stop the service, expand, prepare, swap,
 * start, wait for the service to report itself alive, then commit — otherwise
 * restore the previous tree, start it again and fail.
 */
function update(dir, options = {}, argv = []) {
  // Everything after `fetch` interprets the published layout, so it runs from the
  // tool copies fetched with that layout rather than from a possibly older copy.
  if (rerunWithPendingTools(dir, argv.length ? argv : ['update', ...updateArguments(options, dir)])) return;
  const freshInstall = !fs.existsSync(path.join(dir, 'app'));
  runHook(options.serviceHook, 'service stop', ['stop']);
  let swapped = false;
  let connected = null;
  // A caller that requires a specific Hub (`--expect-connected`, the installers)
  // waits for that connection: an installation that never paired is not an
  // installation to keep.
  const required = options.expectConnected && options.hubUrl ? hubOrigin(options.hubUrl) : null;
  const restore = failure => {
    try {
      if (freshInstall) {
        // Nothing existed before this run, so undoing it means removing the tree
        // this run created and the service it registered.
        fs.rmSync(path.join(dir, 'app'), { recursive: true, force: true });
        fs.rmSync(stagedDirectory(dir), { recursive: true, force: true });
        fs.rmSync(pendingDirectory(dir), { recursive: true, force: true });
        runHook(options.serviceHook, 'service remove', ['remove']);
      } else {
        rollback(dir, ['rollback', dir]);
        runHook(options.serviceHook, 'service start', ['start']);
      }
      console.error(`Gateway update failed and the previous Gateway was restored: ${failure}`);
    } catch (rollbackError) {
      console.error(`Gateway update failed and its rollback failed too: ${failure}; ${rollbackError.message}`);
    }
  };
  try {
    verifyPending(dir);
    expand(dir, ['expand', dir]);
    runHook(options.prepare, 'prepare', [stagedDirectory(dir)]);
    runHook(options.pairHook, 'pair', [stagedDirectory(dir)]);
    apply(dir, ['apply', dir]);
    swapped = true;
    const startedAt = Date.now();
    // A service that cannot even be started is a failed update, not a Gateway
    // left stopped on a half-applied layout: it must roll back like one.
    runHook(options.serviceHook, 'service start', ['start']);
    // The swapped-in service must report itself alive before the rollback copy is
    // dropped. A caller that requires a specific Hub (`--expect-connected`, the
    // installers) keeps waiting for that connection, because an installation that
    // never paired is not an installation to keep; otherwise "running but not
    // connected yet" is reported rather than treated as a failed update.
    const attempts = Number.isSafeInteger(options.statusAttempts) ? options.statusAttempts : 30;
    for (let attempt = 0; attempt < attempts; attempt++) {
      connected = connectedHubs(dir, { notBefore: startedAt });
      if (connected && (!required || connected.includes(required))) break;
      sleepSeconds(1);
    }
    if (!connected) throw Error('the Gateway service did not report a running state');
  } catch (error) {
    if (swapped || !freshInstall) restore(error.message);
    else {
      fs.rmSync(stagedDirectory(dir), { recursive: true, force: true });
      fs.rmSync(pendingDirectory(dir), { recursive: true, force: true });
      runHook(options.serviceHook, 'service remove', ['remove']);
    }
    throw error;
  }
  commit(dir, ['commit', dir]);
  if (required && !connected.includes(required)) {
    throw Error(`Gateway is running but not connected to ${required}; it will keep retrying.`);
  }
  process.stdout.write(`${JSON.stringify({ connected })}\n`);
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index];
    if (argument === '--hub' || argument === '--service-hook' || argument === '--prepare' || argument === '--pair-hook') {
      const key = { '--hub': 'hubUrl', '--service-hook': 'serviceHook', '--prepare': 'prepare', '--pair-hook': 'pairHook' }[argument];
      if (options[key] || !rest[index + 1]) throw Error(`${argument} requires a value`);
      options[key] = rest[++index];
    } else if (argument === '--expect-connected') options.expectConnected = true;
    else if (argument === '--status-attempts') {
      if (options.statusAttempts !== undefined || !/^[0-9]+$/.test(rest[index + 1] || '')) throw Error('--status-attempts requires a number');
      options.statusAttempts = Number(rest[++index]);
    }
    else if (argument.startsWith('--')) throw Error(`Unknown option: ${argument}`);
    else positional.push(argument);
  }
  if (positional.length > 1) throw Error('Unexpected arguments');
  return { command, options, dir: gatewayDirectory(positional[0]) };
}

/** Rebuild the argv a step was invoked with, for re-running it from the pending tools. */
function updateArguments(options, dir) {
  const argv = [];
  if (options.hubUrl) argv.push('--hub', options.hubUrl);
  if (options.serviceHook) argv.push('--service-hook', options.serviceHook);
  if (options.prepare) argv.push('--prepare', options.prepare);
  if (options.pairHook) argv.push('--pair-hook', options.pairHook);
  if (options.statusAttempts !== undefined) argv.push('--status-attempts', String(options.statusAttempts));
  argv.push(dir);
  return argv;
}

if (require.main === module) {
  const actions = { apply, commit, expand, fetch, rollback, update };
  try {
    const argv = process.argv.slice(2);
    const { command, options, dir } = parseArguments(argv);
    const action = actions[command];
    if (!action) throw Error(`Usage: node upgrade.js ${Object.keys(actions).sort().join('|')} [--hub <hub-url>] [--service-hook <file>] [--prepare <file>] [--pair-hook <file>] [--status-attempts <n>] [gateway-dir]`);
    action(dir, options, argv);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { PENDING, PREVIOUS, STAGED, TOOLS, apply, commit, connectedHubs, expand, fetch, gatewayDirectory,
  gatewayManifestUrl, pendingArchive, pendingDirectory, pendingManifest, pendingTools, rollback, stagedDirectory,
  toolDirectory, update, verifyPending };
