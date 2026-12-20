// Gateway program downloads.
//
// The Hub ships the whole Gateway program as ONE manifest plus ONE gzip tar
// archive: `GET /downloads/gateway/manifest.json` describes the layout and
// `GET /downloads/gateway/gateway.tar.gz` carries it, together with the three
// update tools that an installer needs before any Gateway file exists on disk.
// Both are generated from `gateway/gateway-manifest.js`, the same inventory the
// Gateway installs and digests, so a Gateway source file that is not published
// here cannot exist and nothing outside the inventory is exposed as a download.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'path';

const gatewayAssets = path.resolve(__dirname, '../../gateway');

interface GatewayLayoutMember {
  name: string;
  kind: string;
  installedDirectory: string;
  tar: string;
}

interface GatewayLayout {
  GATEWAY_TOOL_FILES: string[];
  GATEWAY_ARCHIVE_NAME: string;
  GATEWAY_ARCHIVE_MEMBERS: GatewayLayoutMember[];
  gatewayRevision: (root: string, options?: { layout?: 'installed' | 'source' }) => string | null;
}

interface GatewayArchiveModule {
  buildDownload: (options: { sourceDir: string }) => { archive: Buffer; manifest: Record<string, unknown> };
}

// Required rather than imported: the Gateway tree is plain CommonJS JavaScript
// that lives outside the server's source root, and both sides must read one
// inventory instead of maintaining a second list here.
const gatewayLayout = require(path.join(gatewayAssets, 'gateway-manifest.js')) as GatewayLayout;
const gatewayArchive = require(path.join(gatewayAssets, 'archive.js')) as GatewayArchiveModule;

export interface GatewayDownload {
  archive: Buffer;
  manifest: Record<string, unknown>;
  revision: string | null;
}

function sourceSignature(): string {
  const hash = createHash('sha256');
  for (const member of gatewayLayout.GATEWAY_ARCHIVE_MEMBERS) {
    const file = path.join(gatewayAssets, member.name);
    if (!existsSync(file)) return `missing:${member.name}`;
    const stat = statSync(file);
    hash.update(member.tar).update(':').update(`${stat.size}:${stat.mtimeMs}`).update('\n');
  }
  return hash.digest('hex');
}

let cached: { signature: string; download: GatewayDownload } | null = null;

/**
 * The published archive and manifest, rebuilt whenever any shipped Gateway file
 * changes so a development server or a partially deployed Hub cannot serve a
 * bundle that disagrees with its own assets.
 */
export function gatewayDownload(): GatewayDownload {
  const signature = sourceSignature();
  if (cached && cached.signature === signature) return cached.download;
  let download: GatewayDownload;
  try {
    const built = gatewayArchive.buildDownload({ sourceDir: gatewayAssets });
    download = { archive: built.archive, manifest: built.manifest, revision: gatewayLayout.gatewayRevision(gatewayAssets, { layout: 'source' }) };
  } catch {
    // A Hub that is missing a shipped Gateway file publishes nothing: the
    // installers read an absent download as "this Hub cannot update Gateway"
    // rather than installing a half-deployed program.
    download = { archive: Buffer.alloc(0), manifest: { unavailable: true }, revision: null };
  }
  cached = { signature, download };
  return download;
}

/** The gateway revision of the program this Hub serves; null when unpublished. */
export function latestGatewayRevision(): string | null {
  return gatewayDownload().revision;
}

/** Test-only: forget the cached bundle. */
export function resetGatewayDownloadCache(): void {
  cached = null;
}

/** Read a published update tool (the copy a Gateway keeps in `app/`). */
export function gatewayToolFile(name: string): Buffer | null {
  if (!gatewayLayout.GATEWAY_TOOL_FILES.includes(name)) return null;
  try { return readFileSync(path.join(gatewayAssets, name)); }
  catch { return null; }
}

/** The published archive, or null when this Hub cannot ship the Gateway. */
export function gatewayArchiveBytes(): Buffer | null {
  const { archive, manifest } = gatewayDownload();
  return manifest.unavailable ? null : archive;
}
