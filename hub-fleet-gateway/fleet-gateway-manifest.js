'use strict';

// The one authoritative inventory of everything a Hub ships to a Gateway.
//
// The Hub builds its Gateway download archive and the gateway revision digest
// from these lists and publishes both in `GET /downloads/fleet-gateway/manifest.json`.
// The installers (`connect.sh`, `connect.ps1`), `hub-fleet-gateway upgrade` and the
// Gateway itself consume that same layout. The Gateway program is one gzip tar
// download instead of one download per source file, so the download list can
// never drift out of sync with the files actually shipped: a file missing from
// this manifest is neither downloaded nor digested, and a file that is not part
// of the Gateway can never be exposed. Installers iterate over the published
// manifest at runtime, and both `archive.js` and the Hub read these lists from
// this module, so shipping a new Gateway source file is a one-line change here.
//
// The Gateway owns every file listed here completely: an update replaces the
// `app/` tree as a unit (retaining the installed `node_modules`) and rewrites the
// Gateway programs and installer copies, so a file an older layout left behind
// cannot survive an upgrade or come back on rollback.

/** Gateway programs that live directly in the Gateway directory, outside `app/`. */
const FLEET_GATEWAY_SERVICE_FILES = ['control.js', 'hub-fleet-gateway', 'service.js'];

/** Installer scripts, served at the Hub origin and kept at the Gateway root. */
const FLEET_GATEWAY_ROOT_FILES = ['connect.ps1', 'connect.sh'];

/**
 * The update tooling, installed into `app/` with everything else. Each is also
 * published standalone so an installer can run the copy the Hub just published
 * before any Gateway file exists on disk, while an installation always keeps a
 * copy that matches its own layout.
 */
const FLEET_GATEWAY_TOOL_FILES = ['archive.js', 'fleet-gateway-manifest.js', 'service-install.js', 'upgrade.js'];

/** The tool file that expands the archive, which `upgrade.js` runs. */
const FLEET_GATEWAY_ARCHIVE_TOOL = 'archive.js';

/** The single Gateway program download: a gzip tar of the whole layout. */
const FLEET_GATEWAY_ARCHIVE_NAME = 'fleet-gateway.tar.gz';

/** Manifest schema and gateway revision digest scheme identifier. */
const FLEET_GATEWAY_MANIFEST_VERSION = 1;
const FLEET_GATEWAY_REVISION_ALGORITHM = 'sha256-layout-v1';

/**
 * Files the archive installs into `<gateway dir>/app`. Everything under `app/` is
 * Gateway program code; `node_modules` is installed by npm and is not shipped.
 */
const FLEET_GATEWAY_APP_FILES = [...['cli.js', 'index.js', 'package.json', 'pi-images.js', 'pi-native-client.js',
  'pi-native-worker.mjs', 'pi-path.mjs', 'pi-provider.js', 'pi-reply.js', 'pi-state.js', 'pi-ui-component.js',
  'pi-ui-dialogs.js', 'quic.js', 'setup.js', 'tailnet.js', 'windows-state.js'], ...FLEET_GATEWAY_TOOL_FILES].sort();

/**
 * Every archive member as `{ name, kind, installedDirectory, tar }`: the archive
 * carries the whole tree the Gateway installs — app files, Gateway programs and
 * the installer scripts. In the Hub's Gateway source tree every file sits at the
 * top level; `installedDirectory` is where the Gateway keeps it, and `tar` is the
 * archive path and the digest member name.
 */
function fleetGatewayArchiveMembers() {
  return [
    ...FLEET_GATEWAY_APP_FILES.map(name => ({ name, kind: 'app', installedDirectory: 'app', tar: fleetGatewayTarName(name, 'app') })),
    ...FLEET_GATEWAY_SERVICE_FILES.map(name => ({ name, kind: 'service', installedDirectory: '', tar: fleetGatewayTarName(name, 'service') })),
    ...FLEET_GATEWAY_ROOT_FILES.map(name => ({ name, kind: 'root', installedDirectory: '', tar: fleetGatewayTarName(name, 'root') })),
  ].sort((left, right) => (left.tar < right.tar ? -1 : left.tar > right.tar ? 1 : 0));
}

/** Tar member name of a manifest file: app files nest under `app/`. */
function fleetGatewayTarName(file, kind) {
  return kind === 'app' ? `app/${file}` : file;
}

/** Where a Hub publishes the Gateway layout description. */
function fleetGatewayManifestPath(origin) {
  return `${origin}/downloads/fleet-gateway/manifest.json`;
}

/** Where a Hub publishes the Gateway program archive. */
function fleetGatewayArchivePath(origin) {
  return `${origin}/downloads/fleet-gateway/${FLEET_GATEWAY_ARCHIVE_NAME}`;
}

/** Where a Hub publishes a tool file before it is installed. */
function fleetGatewayToolPath(origin, file) {
  if (!FLEET_GATEWAY_TOOL_FILES.includes(file)) throw Error(`Gateway tool file is not published standalone: ${file}`);
  return `${origin}/downloads/fleet-gateway/${file}`;
}

/** Where a Hub serves an installer script at its own origin. */
function fleetGatewayRootPath(origin, file) {
  if (!FLEET_GATEWAY_ROOT_FILES.includes(file)) throw Error(`Gateway root file is not published at the origin: ${file}`);
  return `${origin}/${file}`;
}

/**
 * Installed file mode per manifest name. The `hub-fleet-gateway` launcher is an
 * executable script; everything else ships as plain data and runs through its
 * interpreter, so the archive never depends on stored executable bits.
 */
function fleetGatewayFileMode(name) {
  return name === 'hub-fleet-gateway' ? 0o755 : 0o644;
}

/**
 * Gateway revision: over every manifest member, feed
 * `member : SHA-256(content)` into one SHA-256. `root` is either a Gateway
 * installation directory or the Hub's Gateway source tree, selected by `layout`:
 * an installation nests app files under `app/`, while the source tree keeps every
 * file at the top level. Both digest the identical member names, so a Hub and a
 * Gateway agree on the version of the same program. null when any manifest file
 * is missing, so a half-installed Gateway or a half-deployed Hub never claims to
 * be up to date. Files outside this manifest (`node_modules`, leftovers of an
 * older layout) are not digested: only what the Hub ships defines the version.
 */
function fleetGatewayRevision(root, { layout = 'installed', readFile = require('node:fs').readFileSync } = {}) {
  const { createHash } = require('node:crypto');
  const { join } = require('node:path');
  if (layout !== 'installed' && layout !== 'source') throw Error(`Unknown Gateway revision layout: ${layout}`);
  const hash = createHash('sha256');
  for (const { name, installedDirectory, tar } of fleetGatewayArchiveMembers()) {
    let content;
    try { content = readFile(join(root, layout === 'installed' ? installedDirectory : '', name)); }
    catch { return null; }
    hash.update(tar).update(':').update(createHash('sha256').update(content).digest());
  }
  return hash.digest('hex');
}

module.exports = { FLEET_GATEWAY_APP_FILES, FLEET_GATEWAY_ARCHIVE_MEMBERS: fleetGatewayArchiveMembers(), FLEET_GATEWAY_ARCHIVE_NAME,
  FLEET_GATEWAY_ARCHIVE_TOOL, FLEET_GATEWAY_MANIFEST_VERSION, FLEET_GATEWAY_REVISION_ALGORITHM, FLEET_GATEWAY_ROOT_FILES,
  FLEET_GATEWAY_SERVICE_FILES, FLEET_GATEWAY_TOOL_FILES, fleetGatewayArchiveMembers, fleetGatewayArchivePath, fleetGatewayFileMode,
  fleetGatewayManifestPath, fleetGatewayRevision, fleetGatewayRootPath, fleetGatewayTarName, fleetGatewayToolPath };
