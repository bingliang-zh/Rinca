// Gateway program downloads (spec 63: the Go gateway's published release layout).
//
// The Hub ships ONE manifest plus a gzip tar archive. Installers request the
// manifest with their platform, so the archive carries that platform's Gateway
// binary plus common assets; unqualified legacy requests still receive all
// supported platform binaries. The
// authoritative inventory is `internal/fleetgateway/release.go`; the lists below
// are that file's mirror, and `internal/fleetgateway/release_test.go` plus
// `server/tests/fleetGatewayDownloadRoute.test.ts` pin both spellings, so a
// release-layout change fails on both sides at once. Nothing outside the
// inventory is exposed as a download, and `hub-fleet-gateway upgrade` installs
// exactly this layout — there are no standalone update tools any more, because
// the Go binary carries the upgrade itself.
//
// Layout sources: the Node Pi worker sidecar files and the installer scripts are
// the checked-in `hub-fleet-gateway/` assets; the per-platform Gateway programs
// are cross-compiled into the image. `<dataDir>/hub-fleet-gateway/` can override
// the entire binary set. A Hub missing any member of the selected set publishes
// nothing, so an installer never applies a half-deployed layout.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'path';
import * as zlib from 'node:zlib';
import { Buffer } from 'node:buffer';

const gatewayAssets = path.resolve(__dirname, '../../hub-fleet-gateway');

/** Node Pi worker sidecar files: the only Node program files the Go gateway ships. */
const SIDECAR_PROGRAM_FILES = ['pi-images.js', 'pi-native-worker.mjs', 'pi-path.mjs', 'pi-reply.js',
  'pi-transcript-sync.js', 'pi-ui-component.js', 'pi-ui-dialogs.js'];
/** Existing updaters require the original installed names in sha256-layout-v1. */
const INSTALLER_FILES = [
  { source: 'enroll.ps1', installed: 'connect.ps1' },
  { source: 'enroll.sh', installed: 'connect.sh' },
];
/**
 * Node Pi setup programs: the installer runs these after pairing to import the
 * Hub catalog into the user's Pi configuration. They ship in `app/` like the
 * worker sidecar files but the Go gateway never runs them, so they are a
 * separate kind; mirrors `PiSetupProgramFiles` in `internal/fleetgateway/release.go`.
 */
const PI_SETUP_PROGRAM_FILES = ['pi-provider.js'];
/** The Gateway programs one Hub release publishes, as [GOOS, GOARCH] pairs. */
const SUPPORTED_PLATFORMS: Array<[goos: string, goarch: string]> = [
  ['darwin', 'arm64'], ['darwin', 'amd64'], ['linux', 'arm64'], ['linux', 'amd64'], ['windows', 'amd64'],
];

const revisionAlgorithm = 'sha256-layout-v1';
const manifestVersion = 1;
/** The Gateway download: a gzip tar of the platform layout (or full legacy layout). */
const archiveName = 'hub-fleet-gateway.tar.gz';
/** Directory name of the cross-compiled Gateway programs inside the Hub data dir. */
const gatewayBinaryDirectory = 'hub-fleet-gateway';
/** Where the published layout keeps the sidecar program files. */
const appDirectory = 'app';
/** Installed program name prefix; one binary per supported platform follows it. */
const installedBinaryName = 'hub-fleet-gateway';

interface FleetGatewayLayoutMember {
  name: string;
  kind: 'binary' | 'sidecar' | 'tool' | 'installer';
  installedDirectory: string;
  tar: string;
}

export interface FleetGatewayDownload {
  archive: Buffer;
  manifest: Record<string, unknown>;
  revision: string | null;
}

/** The published name of one platform's Gateway program. */
function binaryReleaseName(goos: string, goarch: string): string {
  return `${installedBinaryName}-${goos}-${goarch}${goos === 'windows' ? '.exe' : ''}`;
}

/**
 * Every archive member sorted by tar name: the Hub and the Gateway digest the
 * same sequence in the same order, so a shipped member that is not listed here
 * is neither downloaded nor digested.
 */
function archiveMembers(): FleetGatewayLayoutMember[] {
  return [
    ...SIDECAR_PROGRAM_FILES.map(name => ({ name, kind: 'sidecar' as const, installedDirectory: appDirectory, tar: `${appDirectory}/${name}` })),
    ...PI_SETUP_PROGRAM_FILES.map(name => ({ name, kind: 'tool' as const, installedDirectory: appDirectory, tar: `${appDirectory}/${name}` })),
    ...SUPPORTED_PLATFORMS.map(([goos, goarch]) => {
      const name = binaryReleaseName(goos, goarch);
      return { name, kind: 'binary' as const, installedDirectory: 'bin', tar: `bin/${name}` };
    }),
    ...INSTALLER_FILES.map(({ installed: name }) => ({ name, kind: 'installer' as const, installedDirectory: '', tar: name })),
  ].sort((left, right) => (left.tar < right.tar ? -1 : left.tar > right.tar ? 1 : 0));
}

/** Where this Hub keeps the cross-compiled Gateway programs it publishes. */
function gatewayBinarySourceDir(): string {
  const override = path.resolve(process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data'), gatewayBinaryDirectory);
  const bundled = process.env.HUB_FLEET_GATEWAY_BUNDLED_DIR;
  return !bundled || existsSync(override) ? override : path.resolve(bundled);
}

/** Where the Hub keeps one published member's bytes. */
function memberSourceFile(member: FleetGatewayLayoutMember): string {
  if (member.kind === 'binary') return path.join(gatewayBinarySourceDir(), member.name);
  const installer = INSTALLER_FILES.find(file => file.installed === member.name);
  return path.join(gatewayAssets, installer?.source ?? member.name);
}

/**
 * Installed file mode of one manifest member: Gateway programs and the POSIX
 * installer are executable, everything else ships as plain data, so the archive
 * carries the modes the installation must end up with.
 */
function fileMode(name: string): number {
  return name === installedBinaryName || name.startsWith(`${installedBinaryName}-`) || name === 'connect.sh' ? 0o755 : 0o644;
}

const BLOCK = 512;

function tarHeader(name: string, size: number, mode: number): Buffer {
  if (name.length > 100) throw Error(`Archive member name is too long: ${name}`);
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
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

/** Pack members into a deterministic ustar archive: sorted, fixed modes, fixed mtime. */
function buildTar(members: Array<{ tar: string; mode: number; content: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const member of members) {
    parts.push(tarHeader(member.tar, member.content.length, member.mode), member.content);
    const padding = (BLOCK - (member.content.length % BLOCK)) % BLOCK;
    if (padding) parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const rawSha256 = (data: Buffer) => createHash('sha256').update(data).digest();

/**
 * Gateway revision: over every published member, feed
 * `tar name || ':' || raw SHA-256(content)` into one SHA-256. `sources` maps a
 * member name to its bytes, so the same function digests the Hub's release
 * source tree and a Gateway's installed layout. null when any member is
 * missing, so a half-installed Gateway or a half-deployed Hub never claims to be
 * up to date. `internal/fleetgateway/release.go` implements this byte-for-byte
 * and `TestRevisionMatchesTheCrossLanguageVector` pins the scheme.
 */
function layoutRevision(sources: Map<string, Buffer>): string | null {
  const hash = createHash('sha256');
  for (const member of archiveMembers()) {
    const content = sources.get(member.name);
    if (content === undefined) return null;
    hash.update(member.tar).update(':').update(rawSha256(content));
  }
  return hash.digest('hex');
}

function publishedSources(): Map<string, Buffer> | null {
  const sources = new Map<string, Buffer>();
  for (const member of archiveMembers()) {
    const file = memberSourceFile(member);
    if (!existsSync(file)) return null;
    sources.set(member.name, readFileSync(file));
  }
  return sources;
}

/**
 * Change detector for the published set: every member's size and mtime, so a
 * dropped-in binary or an edited sidecar file rebuilds the bundle immediately
 * and a development server can never serve a bundle that disagrees with its own
 * assets.
 */
function sourceSignature(): string {
  const hash = createHash('sha256');
  for (const member of archiveMembers()) {
    const file = memberSourceFile(member);
    if (!existsSync(file)) return `missing:${member.name}`;
    const stat = statSync(file);
    hash.update(member.tar).update(':').update(file).update(':').update(`${stat.size}:${stat.mtimeMs}`).update('\n');
  }
  return hash.digest('hex');
}

let cached: { signature: string; download: FleetGatewayDownload } | null = null;

/**
 * The published archive and manifest, rebuilt whenever any shipped Gateway file
 * changes. A Hub missing any member publishes `{ unavailable: true }` with a
 * null revision, which the installers read as "this Hub cannot update Gateway".
 */
export function fleetGatewayDownload(platform?: string): FleetGatewayDownload {
  const supported = SUPPORTED_PLATFORMS.map(([goos, goarch]) => `${goos}-${goarch}`);
  if (platform && !supported.includes(platform)) return { archive: Buffer.alloc(0), manifest: { unavailable: true }, revision: null };
  const signature = `${sourceSignature()}:${platform ?? 'all'}`;
  if (cached && cached.signature === signature) return cached.download;
  const sources = publishedSources();
  let download: FleetGatewayDownload;
  if (!sources) {
    download = { archive: Buffer.alloc(0), manifest: { unavailable: true }, revision: null };
  } else {
    const allMembers = archiveMembers();
    const included = allMembers.filter(member => member.kind !== 'binary' || !platform
      || member.name === `hub-fleet-gateway-${platform}${platform.startsWith('windows-') ? '.exe' : ''}`);
    const bytes = zlib.gzipSync(buildTar(included.map(member => ({
      tar: member.tar, mode: fileMode(member.name), content: sources.get(member.name)!,
    }))), { level: 9 });
    const query = platform ? `?platform=${encodeURIComponent(platform)}` : '';
    download = {
      archive: bytes,
      manifest: {
        version: manifestVersion,
        algorithm: revisionAlgorithm,
        revision: layoutRevision(sources),
        archive: { name: archiveName, download: `/downloads/fleet-gateway/${archiveName}${query}`, size: bytes.length, sha256: sha256(bytes), members: included.map(member => member.tar) },
        members: allMembers.map(member => ({
          name: member.tar, size: sources.get(member.name)!.length, sha256: sha256(sources.get(member.name)!),
        })),
      },
      revision: layoutRevision(sources),
    };
  }
  cached = { signature, download };
  return download;
}

/** The gateway revision of the program this Hub serves; null when unpublished. */
export function latestFleetGatewayRevision(): string | null {
  return fleetGatewayDownload().revision;
}

/** Test-only: forget the cached bundle. */
export function resetFleetGatewayDownloadCache(): void {
  cached = null;
}

/** The published archive, or null when this Hub cannot ship the Gateway. */
export function fleetGatewayArchiveBytes(platform?: string): Buffer | null {
  const { archive, manifest } = fleetGatewayDownload(platform);
  return manifest.unavailable ? null : archive;
}
