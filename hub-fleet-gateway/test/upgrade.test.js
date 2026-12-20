'use strict';

// The Gateway update flow end to end: a Hub publishes its manifest and archive,
// the packaged updater downloads, verifies, expands and swaps them, and the
// platform service is driven only through the injected hook. Every test uses the
// real published bundle built from this source tree (or a copy with one file
// changed), so they fail if a device could ever end up with a layout that does
// not match what a Hub advertises — the class of bug where one shipped file is
// missing from a download list.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, statSync, symlinkSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const manifest = require('../fleet-gateway-manifest');
const archive = require('../archive');

const source = __dirname.replace(/[/\\]test$/, '');

/**
 * Serve one published Hub's download set: manifest, archive and tools. The server
 * runs in its own process because the update steps are synchronous, and a server
 * in this process could not answer while the test blocks on them.
 */
async function hubFixture(t, assetsDir) {
  const server = spawn(process.execPath, ['-e', `
const { createServer } = require('node:http');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const assets = process.argv[1];
const server = createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname.split('/').pop();
  const file = name === 'manifest.json' || name === 'fleet-gateway.tar.gz' ? join(assets, name) : join(assets, 'tools', name || '');
  if (!existsSync(file)) { res.writeHead(404).end(); return; }
  const body = readFileSync(file);
  res.writeHead(200, { 'content-length': body.length }).end(body);
});
server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));
`, assetsDir], { stdio: ['ignore', 'pipe', 'inherit'] });
  // The fixture prints the port it listens on, so no port needs reserving.
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('the fixture Hub did not start')), 15_000);
    server.stdout.setEncoding('utf8');
    let buffer = '';
    server.stdout.on('data', chunk => {
      buffer += chunk;
      const match = /^(\d+)$/m.exec(buffer);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    });
    server.on('exit', () => { clearTimeout(timeout); reject(Error('the fixture Hub exited before listening')); });
  });
  t.after(() => { if (server.exitCode === null) server.kill('SIGKILL'); });
  return `http://127.0.0.1:${port}`;
}

/** A Gateway source tree a test can modify before publishing it. */
function sourceTree(t, mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const member of manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS) cpSync(join(source, member.name), join(dir, member.name));
  if (mutate) mutate(dir);
  return dir;
}

/** Publish a source tree the way the Hub serves it, and return its manifest. */
function publishTo(assetsDir, mutate) {
  const built = archive.buildDownload({ sourceDir: assetsDir });
  writeFileSync(join(assetsDir, 'manifest.json'), JSON.stringify(built.manifest));
  writeFileSync(join(assetsDir, manifest.FLEET_GATEWAY_ARCHIVE_NAME), built.archive);
  mkdirSync(join(assetsDir, 'tools'), { recursive: true });
  for (const name of manifest.FLEET_GATEWAY_TOOL_FILES) cpSync(join(assetsDir, name), join(assetsDir, 'tools', name));
  const manifestFile = join(assetsDir, 'manifest.json');
  if (mutate) mutate(assetsDir, manifestFile);
  return JSON.parse(readFileSync(manifestFile, 'utf8'));
}

/** Publish a modified release of the current Gateway. */
async function publishedRelease(t, mutate) {
  const assets = sourceTree(t);
  if (mutate) mutate(assets);
  return { assets, origin: await hubFixture(t, assets), manifest: publishTo(assets) };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The injected platform hooks: they record every service call, stand in for npm
 * dependency installation, and decide whether the service ever reports itself
 * running (the updater's only liveness signal).
 */
function hooks(t, dir, { failPrepare = false, failStartFile = null, reportStatus = true } = {}) {
  const directory = join(dir, 'hooks');
  mkdirSync(directory, { recursive: true });
  const log = join(directory, 'hook.log');
  const service = join(directory, 'service.sh');
  const prepare = join(directory, 'prepare.sh');
  writeFileSync(service, `#!/bin/bash
set -uo pipefail
echo "$1" >> '${log}'
# A service whose live tree is broken cannot start, and starts fine once a
# rollback puts the previous tree back — start only fails while the marker file
# (the release's changed shipped file) says the broken layout is installed.
if [ "$1" = start ] && grep -q 'crashes on startup' '${failStartFile}' 2>/dev/null; then echo "the new release crashes on startup" >&2; exit 1; fi
if [ "$1" = start ] && [ '${reportStatus}' = true ]; then
  # The fixture "service" reports the test process as its live pid: the status
  # file is the updater's only liveness signal, and the test outlives the hook.
  node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ pid: Number(process.env.HUB_FLEET_GATEWAY_TEST_PID), time: Date.now(), connected: [process.env.HUB_FLEET_GATEWAY_TEST_HUB] }))' '${join(dir, 'service-status.json')}'
fi
exit 0
`, { mode: 0o755 });
  writeFileSync(prepare, `#!/bin/bash
set -uo pipefail
echo "prepare $1" >> '${log}'
mkdir -p "$1/app/node_modules"
${failPrepare ? 'echo "dependency installation failed" >&2; exit 1' : 'exit 0'}
`, { mode: 0o755 });
  chmodSync(service, 0o755);
  chmodSync(prepare, 0o755);
  return { directory, log, service, prepare };
}

/** Run `upgrade.js` from the copy in `from`, updating the tree in `dir`. */
/**
 * The installer sequence: `fetch` with whatever copy of the updater is at hand (a
 * fresh install uses the published one), then `update`, which re-runs itself from
 * the tool set `fetch` downloaded and needs no Hub access of its own.
 */
function update(t, from, dir, origin, { attempts = 10, extra = {} } = {}) {
  const fix = extra.hooks || hooks(t, dir);
  const environment = { ...process.env, HUB_FLEET_GATEWAY_TEST_HUB: origin, HUB_FLEET_GATEWAY_TEST_PID: String(process.pid) };
  const fetchRun = spawnSync(process.execPath, [join(from, 'upgrade.js'), 'fetch', '--hub', origin, dir],
    { encoding: 'utf8', env: environment });
  if (fetchRun.status !== 0) return { result: fetchRun, fix };
  const result = spawnSync(process.execPath, [join(dir, 'pending', 'tools', 'upgrade.js'), 'update',
    '--service-hook', fix.service, '--prepare', fix.prepare, '--status-attempts', String(attempts),
    '--expect-connected', dir], { encoding: 'utf8', env: environment });
  return { result, fix };
}

test('a fresh install applies the published layout and starts the service', async t => {
  const dir = workspace(t);
  const hub = await publishedRelease(t);
  const { result, fix } = await update(t, hub.assets, dir, hub.origin);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(fix.log, 'utf8').trim().split('\n'), ['stop', `prepare ${join(dir, 'staged')}`, 'start'],
    'the service is stopped before the swap and started after it');
  assert.equal(manifest.fleetGatewayRevision(dir), hub.manifest.revision);
  assert.ok(existsSync(join(dir, 'app', 'node_modules')), 'the prepared dependencies survive the swap');
  assert.equal(statSync(join(dir, 'hub-fleet-gateway')).mode & 0o111, 0o111, 'the launcher is executable');
  for (const leftover of ['pending', 'staged', 'app.previous']) {
    assert.ok(!existsSync(join(dir, leftover)), `${leftover} is cleaned up after success`);
  }
});

test('the update re-run recognizes its own tools through a symlinked path', async t => {
  // macOS hands out /var/... tmp paths that symlink to /private/var, and Node
  // reports a spawned script's __dirname through the canonical path. The
  // updater must compare directories canonically, or the pending-tools copy
  // believes it is a different copy and re-spawns itself forever until the
  // machine runs out of processes. The symlink here reproduces that class
  // of path on any OS.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-gateway-symlink-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const link = join(root, 'link');
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), link);
  const dir = join(link, 'gateway');
  const hub = await publishedRelease(t);
  const { result } = await update(t, hub.assets, dir, hub.origin);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(manifest.fleetGatewayRevision(dir), hub.manifest.revision);
});

test('an update replaces the whole layout, including files an older layout left behind', async t => {
  const dir = workspace(t);
  const first = await publishedRelease(t);
  assert.equal((await update(t, first.assets, dir, first.origin)).result.status, 0);

  // A file the current manifest no longer lists, as written by an older install.
  writeFileSync(join(dir, 'app', 'legacy-tool.js'), 'stale\n');
  const next = await publishedRelease(t, assets => {
    writeFileSync(join(assets, 'pi-state.js'), readFileSync(join(assets, 'pi-state.js'), 'utf8') + '\n// next Hub release\n');
  });
  assert.notEqual(next.manifest.revision, manifest.fleetGatewayRevision(dir), 'the Hub publishes a different revision');

  const { result } = await update(t, next.assets, dir, next.origin);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(manifest.fleetGatewayRevision(dir), next.manifest.revision);
  assert.match(readFileSync(join(dir, 'app', 'pi-state.js'), 'utf8'), /next Hub release/);
  assert.ok(!existsSync(join(dir, 'app', 'legacy-tool.js')), 'a leftover file from the older layout cannot survive');
  assert.ok(!existsSync(join(dir, 'app.previous')), 'the rollback copy is dropped after success');
});

test('a failed prepare restores the previous Gateway', async t => {
  const dir = workspace(t);
  const first = await publishedRelease(t);
  assert.equal((await update(t, first.assets, dir, first.origin)).result.status, 0);

  const next = await publishedRelease(t, assets => writeFileSync(join(assets, 'pi-state.js'), 'must never be installed\n'));
  const { result, fix } = await update(t, next.assets, dir, next.origin, { extra: { hooks: hooks(t, dir, { failPrepare: true }) } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /previous Gateway was restored/);
  assert.equal(manifest.fleetGatewayRevision(dir), first.manifest.revision, 'the previous release is back');
  assert.equal(readFileSync(join(dir, 'app', 'pi-state.js'), 'utf8'), readFileSync(join(first.assets, 'pi-state.js'), 'utf8'));
  assert.ok(!existsSync(join(dir, 'app', 'new-step.js')), 'the rejected layout never became live');
  assert.ok(readFileSync(fix.log, 'utf8').includes('start'), 'the service is started again');
});

test('a service that never reports running rolls the update back', async t => {
  const dir = workspace(t);
  const first = await publishedRelease(t);
  assert.equal((await update(t, first.assets, dir, first.origin)).result.status, 0);
  const revisionBefore = manifest.fleetGatewayRevision(dir);

  const next = await publishedRelease(t, assets => {
    writeFileSync(join(assets, 'pi-state.js'), readFileSync(join(assets, 'pi-state.js'), 'utf8') + '\n// broken release\n');
  });
  const { result } = await update(t, next.assets, dir, next.origin,
    { attempts: 2, extra: { hooks: hooks(t, dir, { reportStatus: false }) } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not report a running state/);
  assert.equal(manifest.fleetGatewayRevision(dir), revisionBefore, 'the previous Gateway runs again');
});

test('a release whose service cannot start rolls back and restarts the previous one', async t => {
  const dir = workspace(t);
  const first = await publishedRelease(t);
  assert.equal((await update(t, first.assets, dir, first.origin)).result.status, 0);

  const next = await publishedRelease(t, assets => writeFileSync(join(assets, 'pi-reply.js'), '// E2E release: crashes on startup\n'));
  const { result, fix } = await update(t, next.assets, dir, next.origin,
    { extra: { hooks: hooks(t, dir, { failStartFile: join(dir, 'app', 'pi-reply.js') }) } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /previous Gateway was restored/);
  assert.equal(manifest.fleetGatewayRevision(dir), first.manifest.revision, 'the broken swap was undone');
  const log = readFileSync(fix.log, 'utf8');
  assert.ok(log.lastIndexOf('start') > log.lastIndexOf('stop'), 'the previous service is started again');
});

test('a failed first install leaves no Gateway behind', async t => {
  const dir = workspace(t);
  const hub = await publishedRelease(t);
  const { result, fix } = await update(t, hub.assets, dir, hub.origin, { extra: { hooks: hooks(t, dir, { failPrepare: true }) } });
  assert.notEqual(result.status, 0);
  assert.ok(!existsSync(join(dir, 'app')), 'no half-installed Gateway directory');
  assert.ok(!existsSync(join(dir, 'staged')) && !existsSync(join(dir, 'pending')));
  assert.match(readFileSync(fix.log, 'utf8'), /prepare /, 'the failure happened during preparation');
});

test('a tampered download is refused before anything is installed', async t => {
  const dir = workspace(t);
  const hub = await publishedRelease(t);
  const assets = sourceTree(t);
  const published = publishTo(assets, assetsDir => {
    const file = join(assetsDir, manifest.FLEET_GATEWAY_ARCHIVE_NAME);
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('tampered')]));
  });
  assert.ok(published.revision);
  const { result } = await update(t, assets, dir, await hubFixture(t, assets));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the manifest|size does not match/);
  assert.ok(!existsSync(join(dir, 'app')), 'nothing is installed from a download that failed verification');
  assert.ok(!existsSync(join(dir, 'pending')), 'the rejected download is cleaned up');
});

test('an outdated installed updater is replaced before it applies the new layout', async t => {
  const dir = workspace(t);
  const first = await publishedRelease(t);
  assert.equal((await update(t, first.assets, dir, first.origin)).result.status, 0);

  // The installed updater predates the published layout: driving it must still end
  // with the published code installed, because it fetches the published tools and
  // re-runs every step from them.
  writeFileSync(join(dir, 'app', 'upgrade.js'), readFileSync(join(dir, 'app', 'upgrade.js'), 'utf8').replace("const PENDING = 'pending';", "const PENDING = 'pending'; // an old release"));
  const installedOldCopy = readFileSync(join(dir, 'app', 'upgrade.js'), 'utf8');
  const next = await publishedRelease(t, assets => {
    writeFileSync(join(assets, 'pi-state.js'), readFileSync(join(assets, 'pi-state.js'), 'utf8') + '\n// newer\n');
  });
  const { result } = await update(t, join(dir, 'app'), dir, next.origin);
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(installedOldCopy, readFileSync(join(dir, 'app', 'upgrade.js'), 'utf8'), 'the installed updater was replaced');
  assert.equal(readFileSync(join(dir, 'app', 'upgrade.js'), 'utf8'), readFileSync(join(source, 'upgrade.js'), 'utf8'),
    'the installed updater is the published copy');
  assert.equal(manifest.fleetGatewayRevision(dir), next.manifest.revision);
});

test('a Hub that publishes nothing leaves the installation untouched', async t => {
  const dir = workspace(t);
  const empty = mkdtempSync(join(tmpdir(), 'gateway-empty-hub-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const { result } = await update(t, source, dir, await hubFixture(t, empty), { attempts: 1 });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Download failed|publishes no Gateway archive/);
  assert.ok(!existsSync(join(dir, 'app')));
});

test('the launcher drives service status through the packaged tool', async t => {
  const home = workspace(t);
  mkdirSync(join(home, '.hub-fleet-gateway', 'app'), { recursive: true });
  cpSync(join(source, 'service-install.js'), join(home, '.hub-fleet-gateway', 'app', 'service-install.js'));
  // PATH can resolve node to a shim that needs the real HOME. Keep the
  // temporary installation isolated while using this test's Node executable.
  const status = spawnSync('/bin/bash', [join(source, 'hub-fleet-gateway'), 'status'], {
    encoding: 'utf8', env: { ...process.env, HOME: home, HUB_FLEET_GATEWAY_NODE: process.execPath },
  });
  assert.equal(status.status, 0, status.stderr);
  // The Gateway has no package version: its identity is the layout revision
  // the Hub compares, so status must not claim a version number.
  assert.doesNotMatch(status.stdout, /Version/i);
  assert.match(status.stdout, /Status: .*(running|stopped)/);
  assert.match(status.stdout, /Connected Hubs: /);
  const help = spawnSync('/bin/bash', [join(source, 'hub-fleet-gateway'), '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /upgrade\s+Update Gateway from a Hub/);
});
