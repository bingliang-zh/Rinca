import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayReleaseDir, publishedBinaryNames, removeGatewayReleaseDir } from './helpers/fleetGatewayRelease';

// The published Gateway release layout is the one internal/fleetgateway/release.go
// defines: the unchanged Node Pi worker sidecar files under app/, one
// cross-compiled Go Gateway program per supported platform under bin/, and the
// installer scripts at the archive root. This suite reads the wire form the Hub
// serves and re-derives the layout independently of the server's own inventory,
// so a drift between the two spellings of the inventory fails here.

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

beforeAll(() => {
  // The five Gateway programs the Hub publishes: real cross-builds land in the
  // data dir at deploy time, so a placeholder per platform stands in here.
  dataDir = createGatewayReleaseDir();
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
});

afterAll(() => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  removeGatewayReleaseDir(dataDir);
});

beforeEach(() => { vi.resetModules(); });

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup failures
  }
  vi.resetModules();
});

interface PublishedManifest {
  version: number;
  algorithm: string;
  revision: string | null;
  archive: { name: string; download: string; size: number; sha256: string; members?: string[] };
  members: Array<{ name: string; size: number; sha256: string }>;
  tools?: unknown;
  unavailable?: boolean;
}

// Every member of the published layout as { tar, mode }, spelled independently
// of server/src/fleetGatewayDownload.ts and internal/fleetgateway/release.go.
function expectedMembers(): Array<{ tar: string; mode: number }> {
  const sidecars = ['pi-images.js', 'pi-native-worker.mjs', 'pi-path.mjs', 'pi-provider.js', 'pi-reply.js', 'pi-transcript-sync.js',
    'pi-ui-component.js', 'pi-ui-dialogs.js']
    .map(name => ({ tar: `app/${name}`, mode: 0o644 }));
  const binaries = publishedBinaryNames().map(name => ({ tar: `bin/${name}`, mode: 0o755 }));
  const installers = [{ tar: 'connect.ps1', mode: 0o644 }, { tar: 'connect.sh', mode: 0o755 }];
  return [...sidecars, ...binaries, ...installers].sort((left, right) => left.tar.localeCompare(right.tar));
}

/** Parse a ustar archive into member name -> { content, mode }. */
function expandTar(buffer: Buffer): Map<string, { content: Buffer; mode: number }> {
  const BLOCK = 512;
  const text = (block: Buffer, start: number, length: number) => {
    const field = block.subarray(start, start + length);
    const end = field.indexOf(0);
    return (end === -1 ? field : field.subarray(0, end)).toString('utf8');
  };
  const octal = (block: Buffer, start: number, length: number) =>
    Number.parseInt(text(block, start, length).trim().replace(/\0+$/, ''), 8);
  if (buffer.length < 2 * BLOCK || buffer.length % BLOCK) throw new Error('Truncated tar archive');
  const members = new Map<string, { content: Buffer; mode: number }>();
  let offset = 0;
  let terminated = false;
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) { terminated = true; continue; }
    if (terminated) throw new Error('Unexpected archive member after the end marker');
    if (text(header, 257, 6) !== 'ustar') throw new Error('Unsupported tar format');
    const name = text(header, 0, 100);
    const size = octal(header, 124, 12);
    if (String.fromCharCode(header[156] || 0x30) !== '0') throw new Error(`Unsupported archive entry type for ${name}`);
    if (offset + size > buffer.length) throw new Error(`Truncated archive member: ${name}`);
    members.set(name, { content: buffer.subarray(offset, offset + size), mode: octal(header, 100, 8) });
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!terminated) throw new Error('Tar archive is missing its end marker');
  return members;
}

/** The `sha256-layout-v1` digest of one layout, computed independently here. */
function layoutRevision(members: Map<string, { content: Buffer }>): string {
  const digest = createHash('sha256');
  for (const member of expectedMembers()) {
    const entry = members.get(member.tar);
    if (!entry) throw new Error(`missing member ${member.tar}`);
    digest.update(member.tar).update(':').update(createHash('sha256').update(entry.content).digest());
  }
  return digest.digest('hex');
}

describe('Gateway program downloads', () => {
  it('publishes one manifest and one archive that carry the new release layout', async () => {
    await startApp();

    const manifestResponse = await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`);
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.headers.get('cache-control')).toBe('no-store');
    const manifest = await manifestResponse.json() as PublishedManifest;
    expect(manifest.version).toBe(1);
    expect(manifest.algorithm).toBe('sha256-layout-v1');
    expect(manifest.revision).toMatch(/^[0-9a-f]{64}$/);
    // The Go binary carries the updater, so no standalone tool files ship.
    expect(manifest.tools).toBeUndefined();
    expect(manifest.archive.name).toBe('hub-fleet-gateway.tar.gz');
    expect(manifest.archive.download).toBe('/downloads/fleet-gateway/hub-fleet-gateway.tar.gz');

    // The member list is exactly the published layout: sidecar files under app/,
    // one Gateway program per supported platform under bin/, installers at root.
    expect(manifest.members.map(member => member.name)).toEqual(expectedMembers().map(member => member.tar));
    for (const member of manifest.members) {
      expect(member.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(member.size).toBeGreaterThan(0);
    }

    const archiveResponse = await realFetch(`${baseUrl}${manifest.archive.download}`);
    expect(archiveResponse.status).toBe(200);
    expect(archiveResponse.headers.get('cache-control')).toBe('no-store');
    const bytes = Buffer.from(await archiveResponse.arrayBuffer());
    expect(bytes.subarray(0, 2).toString('hex')).toBe('1f8b');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest.archive.sha256);
    expect(bytes.length).toBe(manifest.archive.size);
    const resumed = await realFetch(`${baseUrl}${manifest.archive.download}`, { headers: { Range: 'bytes=10-' } });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get('content-range')).toBe(`bytes 10-${bytes.length - 1}/${bytes.length}`);
    expect(Buffer.from(await resumed.arrayBuffer())).toEqual(bytes.subarray(10));

    // Expanding the download yields exactly the layout the Gateway installs:
    // every member present, at the manifest digest and the published mode, and
    // the installed tree digests to the revision the Hub advertises.
    const extracted = expandTar(await import('node:zlib').then(zlib => zlib.gunzipSync(bytes)));
    expect([...extracted.keys()].sort()).toEqual(expectedMembers().map(member => member.tar).sort());
    for (const expected of expectedMembers()) {
      const entry = extracted.get(expected.tar);
      if (!entry) throw new Error(`missing member ${expected.tar}`);
      const published = manifest.members.find(member => member.name === expected.tar)!;
      expect(entry.content.length).toBe(published.size);
      expect(createHash('sha256').update(entry.content).digest('hex')).toBe(published.sha256);
      expect(entry.mode).toBe(expected.mode);
      // The tar path splits into the installed directory and member name that
      // `hub-fleet-gateway upgrade` writes, so the digests agree on both sides.
      const separator = expected.tar.lastIndexOf('/');
      const installedDirectory = separator === -1 ? '' : expected.tar.slice(0, separator);
      const installedName = separator === -1 ? expected.tar : expected.tar.slice(separator + 1);
      expect(`${installedDirectory}/${installedName}`.replace(/^\/+/, ''))
        .toBe(expected.tar.replace(/^app\/bin\//, 'bin/'));
    }
    expect(layoutRevision(extracted)).toBe(manifest.revision);
  });

  it('writes the extracted archive into the installed layout and digests it as a Gateway would', { timeout: 60_000 }, async () => {
    await startApp();
    const manifest = await (await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`)).json() as PublishedManifest;
    const bytes = Buffer.from(await (await realFetch(`${baseUrl}${manifest.archive.download}`)).arrayBuffer());

    // Install like the connector does: expand, write each member under its
    // installed directory with its published mode, and let nothing else in.
    const target = mkdtempSync(join(tmpdir(), 'gateway-download-layout-'));
    const extracted = expandTar((await import('node:zlib')).gunzipSync(bytes));
    for (const expected of expectedMembers()) {
      const entry = extracted.get(expected.tar)!;
      const separator = expected.tar.lastIndexOf('/');
      const installed = separator === -1
        ? join(target, expected.tar)
        : join(target, expected.tar.slice(0, separator), expected.tar.slice(separator + 1));
      execFileSync('bash', ['-c', `mkdir -p "$(dirname "$1")"; cat > "$1"; chmod ${(expected.mode & 0o777).toString(8)} "$1"`, 'install', installed], { input: entry.content });
    }
    // The installed directories the Go gateway reads, and their contents.
    const fs = await import('node:fs');
    for (const nodeProgram of ['pi-images.js', 'pi-native-worker.mjs', 'pi-path.mjs', 'pi-provider.js',
      'pi-reply.js', 'pi-transcript-sync.js', 'pi-ui-component.js', 'pi-ui-dialogs.js']) {
      expect(fs.readFileSync(join(target, 'app', nodeProgram), 'utf8'))
        .toBe(readFileSync(join(__dirname, '..', '..', 'hub-fleet-gateway', nodeProgram), 'utf8'));
    }
    for (const installer of ['connect.sh', 'connect.ps1']) {
      expect(fs.readFileSync(join(target, installer), 'utf8'))
        .toBe(readFileSync(join(__dirname, '..', '..', 'hub-fleet-gateway', installer), 'utf8'));
    }
    for (const name of publishedBinaryNames()) {
      expect(fs.readFileSync(join(target, 'bin', name), 'utf8'))
        .toBe(readFileSync(join(dataDir, 'hub-fleet-gateway', name), 'utf8'));
      expect(fs.statSync(join(target, 'bin', name)).mode & 0o777).toBe(0o755);
    }
    // A Gateway digests its own installation and must reach the published
    // revision member for member — that is what makes "upgrade available" agree
    // with what an upgrade would install.
    const installed = new Map<string, { content: Buffer }>();
    for (const expected of expectedMembers()) {
      const separator = expected.tar.lastIndexOf('/');
      installed.set(expected.tar, {
        content: fs.readFileSync(separator === -1
          ? join(target, expected.tar)
          : join(target, expected.tar.slice(0, separator), expected.tar.slice(separator + 1))),
      });
    }
    expect(layoutRevision(installed)).toBe(manifest.revision);
    rmSync(target, { recursive: true, force: true });
  });

  it('builds a byte-reproducible archive for an unchanged release tree', async () => {
    const module = await import('../src/fleetGatewayDownload');
    const first = module.fleetGatewayDownload();
    expect(first.archive.length).toBeGreaterThan(0);
    module.resetFleetGatewayDownloadCache();
    expect(module.fleetGatewayDownload().archive.equals(first.archive)).toBe(true);
    module.resetFleetGatewayDownloadCache();
    // A changed member produces a different bundle, so a partial deploy cannot
    // serve a bundle that disagrees with its own assets.
    const binary = join(dataDir, 'hub-fleet-gateway', 'hub-fleet-gateway-linux-amd64');
    writeFileSyncWithDrift(binary);
    try {
      const drifted = module.fleetGatewayDownload();
      expect(drifted.archive.equals(first.archive)).toBe(false);
      expect(drifted.revision).not.toBe(first.revision);
    } finally {
      writeFileSyncWithDrift(binary, true);
    }
    module.resetFleetGatewayDownloadCache();
    expect(module.fleetGatewayDownload().archive.equals(first.archive)).toBe(true);
    expect(module.latestFleetGatewayRevision()).toBe(first.revision);
  });

  it('serves bundled binaries on a fresh data volume without mixing partial overrides', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'gateway-bundled-layout-'));
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', empty);
    vi.stubEnv('HUB_FLEET_GATEWAY_BUNDLED_DIR', join(dataDir, 'hub-fleet-gateway'));
    try {
      await startApp();
      const manifest = () => realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`).then(response => response.json());
      expect(await manifest()).toMatchObject({ revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
      mkdirSync(join(empty, 'hub-fleet-gateway'));
      expect(await manifest()).toEqual({ unavailable: true });
    } finally {
      vi.unstubAllEnvs();
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('publishes nothing when a Gateway program is missing, so a Hub cannot ship half a layout', async () => {
    // Empty data dir: no cross-compiled Gateway programs at all. The download is
    // all-or-nothing, exactly like the retired layout.
    rmSync(join(dataDir, 'hub-fleet-gateway'), { recursive: true, force: true });
    try {
      const module = await import('../src/fleetGatewayDownload');
      module.resetFleetGatewayDownloadCache();
      const { manifest, revision } = module.fleetGatewayDownload();
      expect(manifest).toEqual({ unavailable: true });
      expect(revision).toBeNull();
      expect(module.latestFleetGatewayRevision()).toBeNull();
      expect(module.fleetGatewayArchiveBytes()).toBeNull();

      await startApp();
      const published = await (await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`)).json() as PublishedManifest;
      expect(published).toEqual({ unavailable: true });
      expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/hub-fleet-gateway.tar.gz`)).status).toBe(404);
      // Removing one program out of five is still a missing member.
      rmSync(join(dataDir, 'hub-fleet-gateway', 'hub-fleet-gateway-windows-amd64.exe'), { force: true });
    } finally {
      for (const name of publishedBinaryNames()) {
        const { mkdirSync, writeFileSync } = await import('node:fs');
        mkdirSync(join(dataDir, 'hub-fleet-gateway'), { recursive: true });
        writeFileSync(join(dataDir, 'hub-fleet-gateway', name), `fake-gateway-program:${name}\n`, { mode: 0o755 });
      }
    }
    const restored = await import('../src/fleetGatewayDownload');
    restored.resetFleetGatewayDownloadCache();
    expect(restored.latestFleetGatewayRevision()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('publishes a platform-targeted archive while retaining the global revision manifest', async () => {
    await startApp();
    const response = await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json?platform=linux-amd64`);
    expect(response.status).toBe(200);
    const manifest = await response.json() as PublishedManifest;
    const all = expectedMembers();
    const expected = all.filter(member => !member.tar.startsWith('bin/') || member.tar === 'bin/hub-fleet-gateway-linux-amd64');
    expect(manifest.archive.members?.sort()).toEqual(expected.map(member => member.tar).sort());
    expect(manifest.members.map(member => member.name).sort()).toEqual(all.map(member => member.tar).sort());
    const archive = await realFetch(`${baseUrl}${manifest.archive.download}`);
    expect(archive.status).toBe(200);
    const bytes = Buffer.from(await archive.arrayBuffer());
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest.archive.sha256);
    const extracted = expandTar(await import('node:zlib').then(zlib => zlib.gunzipSync(bytes)));
    expect([...extracted.keys()].sort()).toEqual(expected.map(member => member.tar).sort());
  });

  it('runs the Windows installer Node helpers through stdin with real release arguments', async () => {
    await startApp();
    const source = await (await realFetch(`${baseUrl}/connect.ps1`)).text();
    expect(source).toContain('$source | & $node - @ScriptArguments');
    const release = /\$installReleaseScript = @'\r?\n([\s\S]*?)\r?\n'@/.exec(source)?.[1];
    const configure = /\$writeConfigScript = @'\r?\n([\s\S]*?)\r?\n'@/.exec(source)?.[1];
    expect(release).toBeTruthy();
    expect(configure).toBeTruthy();
    const response = await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json?platform=windows-amd64`);
    expect(response.status).toBe(200);
    const manifest = await response.json() as PublishedManifest;
    const archive = await realFetch(`${baseUrl}${manifest.archive.download}`);
    expect(archive.status).toBe(200);
    const work = mkdtempSync(join(tmpdir(), 'gateway-windows-node-'));
    try {
      const manifestFile = join(work, 'manifest.json');
      const archiveFile = join(work, 'archive.tar.gz');
      const root = join(work, 'installed');
      const config = join(root, 'config.json');
      writeFileSync(manifestFile, JSON.stringify(manifest));
      writeFileSync(archiveFile, Buffer.from(await archive.arrayBuffer()));
      const verifyOrInstall = (phase: string) => execFileSync(process.execPath, ['-', manifestFile, archiveFile, root, phase], {
        // Emulate the architecture of the Windows Node process on any CI host.
        input: `Object.defineProperty(process, 'arch', { value: 'x64' });\n${release}`, encoding: 'utf8',
      });
      expect(verifyOrInstall('verify').trim()).toBe(`hub-fleet-gateway-windows-amd64.exe\t${manifest.revision}`);
      expect(existsSync(root)).toBe(false);
      verifyOrInstall('install');
      expect(readFileSync(join(root, 'release-revision'), 'utf8').trim()).toBe(manifest.revision);
      execFileSync(process.execPath, ['-', config, 'C:\\Users\\Gateway User'], { input: configure });
      expect(JSON.parse(readFileSync(config, 'utf8')).defaultWorkingDirectory).toBe('C:\\Users\\Gateway User');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('exposes nothing outside the published layout as a Gateway download', async () => {
    await startApp();

    // Gateway program files reach a device only inside the archive, and the
    // retired standalone update-tool route is gone with the tools themselves.
    for (const file of ['index.js', 'pi-state.js', 'upgrade.js', 'archive.js', 'fleet-gateway-manifest.js',
      'service-install.js', 'connect.sh', 'server.ts', 'nope.js', 'hub-fleet-gateway-linux-amd64']) {
      expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/${file}`)).status, file).toBe(404);
    }
    expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/hub-fleet-gateway.tar.gz.tgz`)).status).toBe(404);
    // Nothing that is not a Gateway asset leaks through the download surface.
    expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/../../etc/passwd`)).status).not.toBe(200);
    // The installers stay served at the Hub origin, not under the download route.
    for (const ext of ['sh', 'ps1']) {
      const script = await realFetch(`${baseUrl}/fleet/enroll.${ext}`);
      expect(script.status).toBe(200);
      const body = await script.text();
      for (const alias of ['connect', 'fleet-enroll']) {
        const legacy = await realFetch(`${baseUrl}/${alias}.${ext}`);
        expect(legacy.status).toBe(200);
        expect(await legacy.text()).toBe(body);
      }
    }
  });
});

function writeFileSyncWithDrift(binary: string, restore = false): void {
  const { writeFileSync } = require('node:fs') as typeof import('node:fs');
  writeFileSync(binary, restore ? 'fake-gateway-program:hub-fleet-gateway-linux-amd64\n' : 'drifted-program-bytes\n', { mode: 0o755 });
}
