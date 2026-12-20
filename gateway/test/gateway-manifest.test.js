'use strict';

// The published layout is defined once, in gateway-manifest.js. These tests keep
// that inventory honest: every listed file must exist to be shipped and digested,
// the digest must describe exactly the shipped files, and no second per-file list
// may reappear in the installers or the Hub download surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const manifest = require('../gateway-manifest');

const source = __dirname.replace(/[/\\]test$/, '');

test('the layout inventory is sorted, deduplicated and complete', () => {
  for (const list of [manifest.GATEWAY_APP_FILES, manifest.GATEWAY_SERVICE_FILES, manifest.GATEWAY_ROOT_FILES, manifest.GATEWAY_TOOL_FILES]) {
    assert.deepEqual([...list].sort(), list, 'file lists are sorted');
    assert.equal(new Set(list).size, list.length, 'file lists have no duplicates');
  }
  // Members are the union of the lists, each exactly once, with unique tar names.
  const members = manifest.GATEWAY_ARCHIVE_MEMBERS;
  assert.equal(members.length, manifest.GATEWAY_APP_FILES.length + manifest.GATEWAY_SERVICE_FILES.length + manifest.GATEWAY_ROOT_FILES.length);
  assert.equal(new Set(members.map(member => member.tar)).size, members.length);
  for (const member of members) {
    assert.ok(!member.tar.startsWith('/') && !member.tar.includes('..'), `safe member path: ${member.tar}`);
    assert.equal(member.tar, manifest.gatewayTarName(member.name, member.kind));
  }
  // The update tooling ships in app/ and is also published standalone.
  for (const name of manifest.GATEWAY_TOOL_FILES) {
    assert.ok(manifest.GATEWAY_APP_FILES.includes(name), `${name} is installed with the program`);
    assert.equal(manifest.gatewayToolPath('https://hub.example.test', name), `https://hub.example.test/downloads/gateway/${name}`);
  }
  assert.throws(() => manifest.gatewayToolPath('https://hub.example.test', 'index.js'), /not published standalone/);
  assert.throws(() => manifest.gatewayRootPath('https://hub.example.test', 'index.js'), /not published at the origin/);
  assert.equal(manifest.gatewayManifestPath('https://hub.example.test'), 'https://hub.example.test/downloads/gateway/manifest.json');
  assert.equal(manifest.gatewayArchivePath('https://hub.example.test'), 'https://hub.example.test/downloads/gateway/gateway.tar.gz');
});

test('every inventoried file exists in the Hub Gateway source tree', () => {
  for (const member of manifest.GATEWAY_ARCHIVE_MEMBERS) {
    const file = join(source, member.name);
    assert.ok(existsSync(file), `${member.name} is a Gateway source file`);
    assert.ok(readFileSync(file).length > 0, `${member.name} is not empty`);
  }
});

test('only the launcher is installed executable', () => {
  assert.equal(manifest.gatewayFileMode('hub-gateway'), 0o755);
  for (const member of manifest.GATEWAY_ARCHIVE_MEMBERS) {
    if (member.name === 'hub-gateway') continue;
    assert.equal(manifest.gatewayFileMode(member.name), 0o644, `${member.name} ships as plain data`);
  }
});

test('the installer and update scripts reference the published download set, never their own file list', () => {
  const connector = readFileSync(join(source, 'connect.sh'), 'utf8');
  const windows = readFileSync(join(source, 'connect.ps1'), 'utf8');
  const hubServer = readFileSync(join(source, '..', 'server', 'src', 'server.ts'), 'utf8');

  // Per-file downloads of Gateway program files are gone on every platform: the
  // only fetches are the manifest, the archive and the manifest's own tool list.
  for (const [name, script] of [['connect.sh', connector], ['connect.ps1', windows]]) {
    const downloads = [...script.matchAll(/downloads\/gateway\/([A-Za-z0-9._-]+)/g)].map(match => match[1]);
    for (const file of downloads) {
      assert.ok(['manifest.json', 'gateway.tar.gz'].includes(file) || manifest.GATEWAY_TOOL_FILES.includes(file),
        `${name} may only fetch the manifest, archive or a published tool, not ${file}`);
    }
    // Neither installer interprets the manifest: both hand the published download
    // set to the packaged updater's fetch step and then drive its update step.
    assert.match(script, /downloads\/gateway\/upgrade\.js|app\/upgrade\.js|app\\upgrade\.js/,
      `${name} runs the packaged updater`);
    assert.match(script, /fetch/, `${name} fetches the published layout`);
    assert.match(script, /update/, `${name} applies the published layout`);
  }
  // The Hub serves the download set from paths.ts; no per-file allowlist returns.
  assert.doesNotMatch(hubServer, /const gatewayFiles = new Set/);
  const paths = readFileSync(join(source, '..', 'server', 'src', 'paths.ts'), 'utf8');
  assert.match(paths, /gateway:\s*\{[\s\S]*?manifest:\s*`\$\{pathBase\.download\}\/gateway\/manifest\.json`/);
  assert.match(paths, /archive:\s*`\$\{pathBase\.download\}\/gateway\/gateway\.tar\.gz`/);
});
