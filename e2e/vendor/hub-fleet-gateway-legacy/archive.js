'use strict';

// Self-contained Gateway program archive reader and writer.
//
// A Hub publishes the whole Gateway program as one gzip tar download plus one
// manifest that describes it, and the installers replace their files by
// expanding that archive, so the set of shipped files can never drift out of
// sync with the set that is downloaded. This module uses nothing outside the Node
// standard library, ships both inside the archive and standalone at
// `GET /downloads/fleet-gateway/archive.js`, and is the only code that writes or reads
// the archive format. The layout itself lives in `fleet-gateway-manifest.js`.
//
// CLI: node archive.js <manifest.json> <fleet-gateway.tar.gz> <target-directory>

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');
const manifest = require('./fleet-gateway-manifest');

// The archive is a few hundred KB; anything larger is a broken or hostile
// download and is refused before it can exhaust memory.
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const BLOCK = 512;

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

function decodeText(block) {
  const end = block.indexOf(0);
  return (end === -1 ? block : block.subarray(0, end)).toString('utf8');
}

function decodeOctal(block) {
  const text = decodeText(block).replace(/\0+$/, '').trim();
  if (!/^[0-7]*$/.test(text) || !text) throw Error('Invalid tar numeric field');
  return Number.parseInt(text, 8);
}

/** A member name is safe only when it stays inside the extraction directory. */
function assertSafeName(name) {
  if (!name || path.isAbsolute(name) || /^[a-zA-Z]:[\\/]/.test(name) || name.split(/[/\\]/).includes('..')) {
    throw Error(`Unsafe archive path: ${name || '(empty)'}`);
  }
  const canonical = name.split('/').filter(part => part && part !== '.').join('/');
  if (!canonical || canonical !== name) throw Error(`Non-canonical archive path: ${name}`);
  return canonical;
}

function insideDirectory(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Parse a ustar archive into a Map of member name to content. */
function expandTar(buffer) {
  if (buffer.length < 2 * BLOCK || buffer.length % BLOCK) throw Error('Truncated tar archive');
  const files = new Map();
  let offset = 0;
  let terminated = false;
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) { terminated = true; continue; }
    if (terminated) throw Error('Unexpected archive member after the end marker');
    if (decodeText(header.subarray(257, 263)) !== 'ustar') throw Error('Unsupported tar format');
    let sum = 0;
    for (let byte = 0; byte < BLOCK; byte++) sum += byte >= 148 && byte < 156 ? 32 : header[byte];
    if (decodeOctal(header.subarray(148, 156)) !== sum) throw Error('Tar header checksum mismatch');
    const name = assertSafeName(decodeText(header.subarray(0, 100)) || decodeText(header.subarray(345, 500)));
    const size = decodeOctal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 0x30);
    if (type !== '0' && type !== '\0') throw Error(`Unsupported archive entry type for ${name}`);
    if (size > MAX_FILE_BYTES) throw Error(`Archive member is too large: ${name}`);
    if (offset + size > buffer.length) throw Error(`Truncated archive member: ${name}`);
    if (files.has(name)) throw Error(`Duplicate archive member: ${name}`);
    files.set(name, buffer.subarray(offset, offset + size));
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!terminated) throw Error('Tar archive is missing its end marker');
  return files;
}

function tarHeader(name, size) {
  if (name.length > 100) throw Error(`Archive member name is too long: ${name}`);
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');      // mode: content only; installers set executable bits
  header.write('0000000\0', 108, 'ascii');      // uid
  header.write('0000000\0', 116, 'ascii');      // gid
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');  // mtime: fixed, so the archive is byte-reproducible
  header.write('        ', 148, 'ascii');       // checksum placeholder while summing
  header.write('0', 156, 'ascii');              // typeflag: regular file
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

/** Pack `files` ({ name, content }) into a deterministic ustar archive. */
function buildTar(files) {
  const parts = [];
  for (const { name, content } of files) {
    assertSafeName(name);
    parts.push(tarHeader(name, content.length), content);
    const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
    if (padding) parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function readJson(file) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw Error(`Invalid Gateway manifest JSON: ${error.message}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Gateway manifest');
  return value;
}

function digestEntries(values, label, authoritativeNames) {
  if (!Array.isArray(values) || !values.length) throw Error(`Gateway manifest ${label} list is missing`);
  const entries = values.map(entry => {
    if (!entry || typeof entry !== 'object' || !/^[0-9a-f]{64}$/.test(entry.sha256 || '')
        || !Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.name !== 'string') {
      throw Error(`Invalid Gateway manifest ${label} entry`);
    }
    return { name: assertSafeName(entry.name), size: entry.size, sha256: entry.sha256 };
  });
  if (new Set(entries.map(entry => entry.name)).size !== entries.length) {
    throw Error(`Gateway manifest ${label} list has duplicates`);
  }
  const listed = entries.map(entry => entry.name).sort();
  if (listed.join('\n') !== [...authoritativeNames].sort().join('\n')) {
    throw Error(`Gateway manifest ${label} list differs from the installed update tool (Hub and Gateway versions are incompatible)`);
  }
  return entries;
}

/** The member and tool names this installed tool knows how to install. */
function authoritativeNames() {
  return {
    members: manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS.map(member => member.tar),
    tools: manifest.FLEET_GATEWAY_TOOL_FILES,
  };
}

/**
 * Validate a published manifest against the layout this copy of the tool knows,
 * then expand the archive and check every member against the manifest digests.
 * Returns `{ values, files, members, tools }` with `files` keyed by member name.
 */
function verifyDownload({ manifestPath, archivePath }) {
  const values = readJson(manifestPath);
  if (values.version !== manifest.FLEET_GATEWAY_MANIFEST_VERSION) throw Error('Unsupported Gateway manifest version');
  if (values.algorithm !== manifest.FLEET_GATEWAY_REVISION_ALGORITHM) throw Error('Unsupported Gateway revision algorithm');
  if (!(values.revision === null || /^[0-9a-f]{64}$/.test(values.revision || ''))) throw Error('Invalid Gateway manifest revision');
  const authoritative = authoritativeNames();
  const members = digestEntries(values.members, 'member', authoritative.members);
  const tools = digestEntries(values.tools, 'tool', authoritative.tools);
  const published = values.archive;
  if (!published || typeof published !== 'object' || published.name !== manifest.FLEET_GATEWAY_ARCHIVE_NAME
      || !Number.isSafeInteger(published.size) || published.size <= 0
      || !/^[0-9a-f]{64}$/.test(published.sha256 || '')) {
    throw Error('Invalid Gateway manifest archive entry');
  }
  const stat = fs.statSync(archivePath);
  if (!stat.isFile()) throw Error('Gateway archive download is not a file');
  if (stat.size !== published.size) throw Error(`Downloaded Gateway archive size does not match the manifest (${stat.size} != ${published.size})`);
  if (stat.size > MAX_ARCHIVE_BYTES) throw Error('Gateway archive is too large');
  const raw = fs.readFileSync(archivePath);
  if (sha256(raw) !== published.sha256) throw Error('Downloaded Gateway archive checksum does not match the manifest');
  let tar;
  try { tar = zlib.gunzipSync(raw); }
  catch (error) { throw Error(`Gateway archive is not valid gzip data: ${error.message}`); }
  let files;
  try { files = expandTar(tar); }
  catch (error) { throw Error(`Invalid Gateway archive: ${error.message}`); }
  if (files.size !== members.length) throw Error(`Gateway archive holds ${files.size} members, expected ${members.length}`);
  for (const entry of members) {
    const content = files.get(entry.name);
    if (content === undefined) throw Error(`Gateway archive is missing ${entry.name}`);
    if (content.length !== entry.size || sha256(content) !== entry.sha256) {
      throw Error(`Gateway archive member does not match the manifest: ${entry.name}`);
    }
  }
  return { values, files, members, tools };
}

function writeFileAtomic(target, content, mode) {
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, content, { mode });
  if (process.platform !== 'win32') fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, target);
}

/** Where a manifest member is installed, relative to the installation root. */
function memberDirectory(member) {
  return member.installedDirectory;
}

/**
 * Expand the published archive into `targetDir`, which must not exist yet: app
 * files under `app/`, Gateway programs and installer copies at the root. Every
 * member is validated before the first byte is written and re-checked after it,
 * so a truncated or unexpected download never leaves a half-expanded tree.
 */
function extractDownload({ manifestPath, archivePath, targetDir }) {
  const { files, members } = verifyDownload({ manifestPath, archivePath });
  const root = path.resolve(targetDir);
  if (fs.existsSync(root)) throw Error(`Gateway archive target already exists: ${root}`);
  fs.mkdirSync(root, { recursive: false, mode: 0o700 });
  try {
    const layout = new Map(manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS.map(member => [member.tar, member]));
    for (const entry of members) {
      const member = layout.get(entry.name);
      const target = path.resolve(root, memberDirectory(member), member.name);
      if (!insideDirectory(root, target)) throw Error(`Unsafe archive target: ${entry.name}`);
      const directory = path.dirname(target);
      if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileAtomic(target, files.get(entry.name), manifest.fleetGatewayFileMode(member.name));
      if (sha256(fs.readFileSync(target)) !== entry.sha256) throw Error(`Extracted Gateway file does not match the manifest: ${entry.name}`);
    }
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return root;
}

/** Build the published archive and manifest body from a Hub Gateway source tree. */
function buildDownload({ sourceDir }) {
  // The Hub keeps every Gateway source file at the top level of its assets
  // directory, whatever the installation layout is.
  const read = member => {
    const file = path.join(sourceDir, member.name);
    if (!fs.existsSync(file)) throw Error(`Gateway source file is missing: ${member.name}`);
    return fs.readFileSync(file);
  };
  const entries = manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS.map(member => {
    const content = read(member);
    return { name: member.tar, size: content.length, sha256: sha256(content) };
  });
  const tar = buildTar(manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS
    .map(member => ({ name: member.tar, content: read(member) })));
  const bytes = zlib.gzipSync(tar, { level: 9 });
  const tools = manifest.FLEET_GATEWAY_TOOL_FILES.map(name => {
    const content = read(manifest.FLEET_GATEWAY_ARCHIVE_MEMBERS.find(member => member.name === name));
    return { name, size: content.length, sha256: sha256(content), download: manifest.fleetGatewayToolPath('', name) };
  });
  return {
    archive: bytes,
    manifest: {
      version: manifest.FLEET_GATEWAY_MANIFEST_VERSION,
      algorithm: manifest.FLEET_GATEWAY_REVISION_ALGORITHM,
      revision: manifest.fleetGatewayRevision(sourceDir, { layout: 'source' }),
      archive: { name: manifest.FLEET_GATEWAY_ARCHIVE_NAME, download: manifest.fleetGatewayArchivePath(''), size: bytes.length, sha256: sha256(bytes) },
      members: entries,
      tools,
    },
  };
}

if (require.main === module) {
  const [manifestPath, archivePath, targetDir] = process.argv.slice(2);
  if (!manifestPath || !archivePath || !targetDir) {
    console.error(`Usage: node ${path.basename(__filename)} <manifest.json> <fleet-gateway.tar.gz> <target-directory>`);
    process.exitCode = 1;
  } else {
    try { extractDownload({ manifestPath, archivePath, targetDir }); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}

module.exports = { MAX_ARCHIVE_BYTES, buildDownload, buildTar, expandTar, extractDownload, sha256, verifyDownload };
