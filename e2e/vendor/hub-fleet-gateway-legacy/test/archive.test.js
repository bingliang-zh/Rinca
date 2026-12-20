'use strict';

// The Gateway program download: one manifest, one gzip tar archive. These tests
// cover both sides of the contract — the Hub builds a bundle whose members are
// exactly the inventory, and a device refuses anything the manifest does not
// vouch for, so a truncated, tampered or unexpected download can never leave a
// half-installed Gateway behind.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } = require('node:fs');
const { join } = require('node:path');
const manifest = require('../fleet-gateway-manifest');
const archive = require('../archive');

const source = __dirname.replace(/[/\\]test$/, '');
const temporaryDirectories = [];

function workspace() {
  const dir = mkdtempSync(join(require('node:os').tmpdir(), 'gateway-archive-'));
  temporaryDirectories.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of temporaryDirectories) rmSync(dir, { recursive: true, force: true });
});

function published() {
  const built = archive.buildDownload({ sourceDir: source });
  const dir = workspace();
  const paths = {
    manifest: join(dir, 'manifest.json'),
    archive: join(dir, manifest.FLEET_GATEWAY_ARCHIVE_NAME),
    target: join(dir, 'installed'),
  };
  writeFileSync(paths.manifest, JSON.stringify(built.manifest));
  writeFileSync(paths.archive, built.archive);
  return { ...paths, values: built.manifest, bytes: built.archive };
}

test('builds a bundle whose members and revision are exactly the inventory', () => {
  const { values, bytes } = published();
  assert.equal(values.version, manifest.FLEET_GATEWAY_MANIFEST_VERSION);
  assert.equal(values.algorithm, manifest.FLEET_GATEWAY_REVISION_ALGORITHM);
  assert.match(values.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(values.members.map(member => member.name),
    manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS.map(member => member.tar));
  assert.deepEqual(values.tools.map(tool => tool.name), manifest.FLEET_GATEWAY_TOOL_FILES);
  // The archive is reproducible: building it twice yields identical bytes, so a
  // Hub's published digest is stable across restarts.
  const again = archive.buildDownload({ sourceDir: source });
  assert.deepEqual(Buffer.compare(again.archive, bytes), 0);
  // The published members hash back to the published revision.
  const { createHash } = require('node:crypto');
  const files = archive.expandTar(require('node:zlib').gunzipSync(bytes));
  const hash = createHash('sha256');
  for (const entry of [...values.members].sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(entry.name).update(':').update(createHash('sha256').update(files.get(entry.name)).digest());
  }
  assert.equal(hash.digest('hex'), values.revision);
});

test('extracts the published layout and installs modes, executables included', () => {
  const { manifest: manifestPath, archive: archivePath, target } = published();
  archive.extractDownload({ manifestPath, archivePath, targetDir: target });
  for (const member of manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS) {
    const installed = join(target, member.installedDirectory, member.name);
    assert.ok(existsSync(installed), `${member.tar} is installed`);
    if (process.platform !== 'win32') {
      assert.equal(statSync(installed).mode & 0o777, manifest.fleetGatewayFileMode(member.name), `${member.tar} mode`);
    }
  }
  // An installation digests to the same revision the Hub published, so the
  // gateway.revision report and the Hub's upgradable flag can never disagree.
  assert.equal(manifest.fleetGatewayRevision(target), archive.verifyDownload({ manifestPath, archivePath }).values.revision);
});

function tamper(label, mutate, expectedError) {
  test(`rejects a download where ${label}`, () => {
    const { manifest: manifestPath, archive: archivePath, target } = published();
    mutate({ manifestPath, archivePath });
    assert.throws(() => archive.verifyDownload({ manifestPath, archivePath }), expectedError);
    assert.throws(() => archive.extractDownload({ manifestPath, archivePath, targetDir: target }), expectedError);
    assert.ok(!existsSync(target) || !existsSync(join(target, 'app', 'index.js')), 'a rejected download never leaves an installed tree');
  });
}

tamper('the archive bytes were changed', ({ archivePath }) => {
  writeFileSync(archivePath, Buffer.concat([readFileSync(archivePath), Buffer.from('!')]));
}, /size does not match|checksum does not match/);

tamper('the archive is truncated', ({ archivePath }) => {
  writeFileSync(archivePath, readFileSync(archivePath).subarray(0, 10));
}, /size does not match/);

tamper('one member no longer matches its manifest digest', ({ manifestPath }) => {
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.members[0].sha256 = '0'.repeat(64);
  writeFileSync(manifestPath, JSON.stringify(values));
}, /does not match the manifest/);

tamper('a member listed by the archive is dropped from the manifest', ({ manifestPath }) => {
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.members.shift();
  writeFileSync(manifestPath, JSON.stringify(values));
}, /differs from the installed update tool/);

tamper('the manifest adds a file that is not part of the Gateway', ({ manifestPath }) => {
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.members.push({ name: 'app/secret.js', size: 1, sha256: '0'.repeat(64) });
  writeFileSync(manifestPath, JSON.stringify(values));
}, /differs from the installed update tool/);

tamper('the tool list is incomplete', ({ manifestPath }) => {
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.tools.pop();
  writeFileSync(manifestPath, JSON.stringify(values));
}, /tool list/);

tamper('the revision is not a digest', ({ manifestPath }) => {
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.revision = 'v0.15.4';
  writeFileSync(manifestPath, JSON.stringify(values));
}, /Invalid Gateway manifest revision/);

tamper('the archive is not gzip data', ({ manifestPath, archivePath }) => {
  // Same length, so the size check passes and only the gzip decode can reject it.
  const bytes = readFileSync(archivePath);
  const replacement = Buffer.from('x'.repeat(bytes.length));
  writeFileSync(archivePath, replacement);
  const values = JSON.parse(readFileSync(manifestPath, 'utf8'));
  values.archive.sha256 = require('node:crypto').createHash('sha256').update(replacement).digest('hex');
  writeFileSync(manifestPath, JSON.stringify(values));
}, /not valid gzip/);

test('rejects a tar that hides unsafe or duplicate members', () => {
  const pack = entries => archive.buildTar(entries.map(([name, content]) => ({ name, content: Buffer.from(content) })));
  // A hostile archive can carry a name buildTar would refuse, so raw blocks are
  // used to check what the reader accepts on its own.
  const rawTar = (name, content = 'x') => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    const body = Buffer.concat([header, Buffer.from(content)]);
    return Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]);
  };
  for (const name of ['../escape.js', '/absolute.js', './relative.js', 'a/../../b.js', '']) {
    assert.throws(() => archive.buildTar([{ name, content: Buffer.from('x') }]), /Unsafe archive path|Non-canonical/, `${name} cannot be packed`);
    assert.throws(() => archive.expandTar(rawTar(name)), /Unsafe archive path|Non-canonical/, `${name} cannot be read`);
  }
  const duplicated = pack([['a.js', 'x'], ['a.js', 'y']]);
  assert.throws(() => archive.expandTar(duplicated), /Duplicate archive member/);
  const truncated = pack([['a.js', 'xxxxxxxx']]).subarray(0, 600);
  assert.throws(() => archive.expandTar(truncated), /Truncated|missing its end marker/);
  const notUstar = pack([['a.js', 'x']]);
  notUstar.fill(0, 257, 263);
  assert.throws(() => archive.expandTar(notUstar), /Unsupported tar format/);
  const badChecksum = pack([['a.js', 'x']]);
  badChecksum[50] = 0x5a;
  assert.throws(() => archive.expandTar(badChecksum), /checksum mismatch/);
  assert.equal(archive.expandTar(pack([['a.js', 'x']])).get('a.js').toString(), 'x');
});

test('refuses to expand into a directory that already exists', () => {
  const { manifest: manifestPath, archive: archivePath, target } = published();
  require('node:fs').mkdirSync(target);
  assert.throws(() => archive.extractDownload({ manifestPath, archivePath, targetDir: target }), /target already exists/);
});

test('the archive CLI reports a bad download instead of installing it', () => {
  const { spawnSync } = require('node:child_process');
  const { manifest: manifestPath, archive: archivePath, target } = published();
  writeFileSync(archivePath, Buffer.from('garbage that is definitely not gzip'));
  const failed = spawnSync(process.execPath, [join(source, 'archive.js'), manifestPath, archivePath, target], { encoding: 'utf8' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /gzip|size does not match/);
  assert.ok(!existsSync(join(target, 'app', 'index.js')));
  const usage = spawnSync(process.execPath, [join(source, 'archive.js')], { encoding: 'utf8' });
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /Usage: node archive\.js/);
});
