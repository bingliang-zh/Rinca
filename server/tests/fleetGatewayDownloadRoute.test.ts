import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-fleet-gateway-download-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

interface PublishedManifest {
  version: number;
  algorithm: string;
  revision: string | null;
  archive: { name: string; download: string; size: number; sha256: string };
  members: Array<{ name: string; size: number; sha256: string }>;
  tools: Array<{ name: string; download: string; size: number; sha256: string }>;
}

describe('Gateway program downloads', () => {
  // Builds and expands the real archive in a child process, so it needs more
  // than the default timeout on a loaded machine.
  it('publishes one manifest and one archive, and installs a matching layout from them', { timeout: 60_000 }, async () => {
    await startApp();

    const manifestResponse = await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`);
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.headers.get('cache-control')).toBe('no-store');
    const manifest = await manifestResponse.json() as PublishedManifest;
    expect(manifest.revision).toMatch(/^[0-9a-f]{64}$/);

    const archiveResponse = await realFetch(`${baseUrl}${manifest.archive.download}`);
    expect(archiveResponse.status).toBe(200);
    const bytes = Buffer.from(await archiveResponse.arrayBuffer());
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest.archive.sha256);
    expect(bytes.length).toBe(manifest.archive.size);

    // A device expands the download with the published tool and gets exactly the
    // layout the manifest describes, at the revision the Hub advertises.
    const target = mkdtempSync(join(tmpdir(), 'gateway-download-layout-'));
    const pending = join(target, 'pending');
    const extracted = join(target, 'installed');
    const fs = await import('node:fs/promises');
    await fs.mkdir(join(pending, 'tools'), { recursive: true });
    await fs.writeFile(join(pending, 'manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(join(pending, manifest.archive.name), bytes);
    for (const tool of manifest.tools) {
      const response = await realFetch(`${baseUrl}${tool.download}`);
      expect(response.status).toBe(200);
      await fs.writeFile(join(pending, 'tools', tool.name), Buffer.from(await response.arrayBuffer()));
    }
    const { execFileSync } = await import('node:child_process');
    const fleetGatewayAssets = join(__dirname, '..', '..', 'hub-fleet-gateway');
    execFileSync(process.execPath, [join(fleetGatewayAssets, 'archive.js'), join(pending, 'manifest.json'),
      join(pending, manifest.archive.name), extracted]);

    const { fleetGatewayRevision } = await import('../../hub-fleet-gateway/fleet-gateway-manifest.js');
    expect(fleetGatewayRevision(extracted)).toBe(manifest.revision);
    // Every shipped member exists where the layout says, and the tool copies the
    // updater will run are the ones the Hub published.
    const { FLEET_GATEWAY_ARCHIVE_MEMBERS } = await import('../../hub-fleet-gateway/fleet-gateway-manifest.js');
    for (const member of FLEET_GATEWAY_ARCHIVE_MEMBERS) {
      const installed = await fs.readFile(join(extracted, member.installedDirectory, member.name));
      expect(installed.length).toBeGreaterThan(0);
    }
    for (const tool of manifest.tools) {
      const installed = await fs.readFile(join(extracted, 'app', tool.name));
      expect(createHash('sha256').update(installed).digest('hex')).toBe(tool.sha256);
    }
    rmSync(target, { recursive: true, force: true });
  });

  it('exposes nothing outside the published layout as a Gateway download', async () => {
    await startApp();

    // The old per-file route is gone: Gateway program files reach a device only
    // inside the archive, and only the update tools are published standalone.
    for (const file of ['index.js', 'pi-state.js', 'pi-revision.js', 'hub-fleet-gateway', 'service.js']) {
      expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/${file}`)).status).toBe(404);
    }
    const manifest = await (await realFetch(`${baseUrl}/downloads/fleet-gateway/manifest.json`)).json() as PublishedManifest;
    expect(manifest.tools.map(tool => tool.name).sort()).toEqual(['archive.js', 'fleet-gateway-manifest.js', 'service-install.js', 'upgrade.js']);
    for (const tool of manifest.tools) {
      expect((await realFetch(`${baseUrl}${tool.download}`)).status).toBe(200);
      expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/${tool.name}`)).status).toBe(200);
    }
    expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/nope.js`)).status).toBe(404);
    expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/fleet-gateway.tar.gz.tgz`)).status).toBe(404);
    // Nothing that is not a Gateway asset leaks through the download surface.
    expect((await realFetch(`${baseUrl}/downloads/fleet-gateway/../../etc/passwd`)).status).not.toBe(200);
  });
});
