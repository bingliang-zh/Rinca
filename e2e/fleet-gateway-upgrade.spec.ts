import { afterAll, beforeAll, expect, it } from 'vitest';
import { startGatewayUpgradeEnvironment, waitFor, type GatewayUpgradeEnvironment } from './harness/gateway-upgrade.js';

// Hermetic end-to-end for the Hub Gateway download and upgrade system: a clean
// container runs the real hub, installs the Gateway through the real connect.sh
// (one manifest plus one archive, never one download per file), upgrades through
// the installed hub-fleet-gateway command when the hub publishes a new release, rolls
// that upgrade back when the new release's service cannot start, and upgrades
// successfully once the release is fixed again. The entrypoint fails loudly if any
// step misbehaves; these assertions re-check the result from outside the install
// flow — published revisions, the installed tree's digests, and the hub's own
// download surface.

let env: GatewayUpgradeEnvironment;
beforeAll(async () => { env = await startGatewayUpgradeEnvironment(); });
afterAll(async () => { await env?.stop(); });

it('installs, upgrades, rolls back and recovers against a real hub', async () => {
  await waitFor(async () => {
    const state = await env.exec('test -s /tmp/scenario-status && echo finished; test -f /tmp/retried-revision && echo ready');
    if (state.output.includes('ready')) return;
    if (state.output.includes('finished')) {
      const status = (await env.readFile('/tmp/scenario-status')).trim();
      throw Error(`gateway install/upgrade scenario exited with status ${status}; entrypoint log: ${(await env.exec('tail -60 /tmp/entrypoint.log')).output}`);
    }
    throw Error('gateway install/upgrade scenario still running');
  }, 'gateway upgrade scenario', 600_000);

  const revision = async (path: string) => (await env.readFile(path)).trim();
  const published = async (name: string) =>
    JSON.parse(await env.readFile(`/tmp/published-${name}.json`)).revision as string;
  const installed = await revision('/tmp/installed-revision');
  const upgraded = await revision('/tmp/upgraded-revision');
  const retried = await revision('/tmp/retried-revision');
  const [publishedBefore, publishedAfter, publishedBroken, publishedFixed] =
    [await published('before'), await published('after'), await published('broken'), await published('fixed')];

  // Every step moved the installation to exactly the revision the hub published at
  // that moment, and the three releases really were three different layouts.
  expect(installed).toBe(publishedBefore);
  expect(upgraded).toBe(publishedAfter);
  expect(retried).toBe(publishedFixed);
  // Install, upgrade, rejected release and fix were four different layouts; the
  // rollback proved the rejected one never became the installation.
  expect(new Set([publishedBefore, publishedAfter, publishedBroken, publishedFixed]).size).toBe(4);

  // The failed update rolled back rather than crashing: it reported the restore,
  // and the service it restored stayed alive and connected.
  expect(await env.readFile('/tmp/upgrade-broken.log')).toContain('previous Gateway was restored');
  const status = await env.readFile('/tmp/status.log');
  expect(status).toMatch(/Status: .*running/);
  expect(status).toMatch(/Connected Hubs: .*127\.0\.0\.1:4000/);
  // After the failed update the restored release ran and reconnected too.
  const afterRollback = await env.readFile('/tmp/status-after-rollback.log');
  expect(afterRollback).toMatch(/Status: .*running/);
  expect(afterRollback).toMatch(/Connected Hubs: .*127\.0\.0\.1:4000/);

  // The installed tree matches the published bundle member for member: every file
  // the manifest names is present with the manifest's digest, and only the
  // launcher carries an executable bit.
  const keys = JSON.parse(await env.readFile('/tmp/keys.json'));
  const drift = await env.exec(`node -e '
const { FLEET_GATEWAY_ARCHIVE_MEMBERS, fleetGatewayFileMode } = require("/repo/hub-fleet-gateway/fleet-gateway-manifest");
const { createHash } = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const dir = join(process.env.HOME, ".hub-fleet-gateway");
const manifest = JSON.parse(readFileSync("/tmp/published-fixed.json", "utf8"));
// Published manifest members key their digest by the archive path, named 'name'.
const byTar = new Map(manifest.members.map(m => [m.name, m]));
const problems = [];
for (const member of FLEET_GATEWAY_ARCHIVE_MEMBERS) {
  const entry = byTar.get(member.tar);
  if (!entry) { problems.push("unpublished: " + member.tar); continue; }
  let body;
  try { body = readFileSync(join(dir, member.installedDirectory, member.name)); }
  catch { problems.push("missing: " + member.tar); continue; }
  if (createHash("sha256").update(body).digest("hex") !== entry.sha256) problems.push("digest: " + member.tar);
  const mode = statSync(join(dir, member.installedDirectory, member.name)).mode & 0o777;
  if (mode !== fleetGatewayFileMode(member.name)) problems.push("mode: " + member.tar + " " + mode.toString(8));
}
if (problems.length) { process.stdout.write(problems.join("\\n")); process.exit(1); }
'`);
  expect(drift.output.trim()).toBe('');

  // The hub serves the whole program as the published set and nothing else: the
  // per-file routes that used to carry Gateway sources one by one are gone.
  const manifest = await (await fetch(`${env.base}/downloads/fleet-gateway/manifest.json`)).json();
  expect(manifest.archive.name).toBe('fleet-gateway.tar.gz');
  expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(
    ['archive.js', 'fleet-gateway-manifest.js', 'service-install.js', 'upgrade.js']);
  expect(manifest.revision).toBe(publishedFixed);
  for (const path of ['/downloads/fleet-gateway/index.js', '/downloads/fleet-gateway/pi-revision.js',
    '/downloads/fleet-gateway/connect.sh', '/downloads/fleet-gateway/server.ts', '/downloads/fleet-gateway/fleet-gateway-manifest.js/../../server.ts']) {
    expect((await fetch(`${env.base}${path}`)).status, path).toBe(404);
  }
  for (const tool of manifest.tools) {
    expect((await fetch(`${env.base}${tool.download}`)).status, tool.name).toBe(200);
  }
  const archive = await fetch(`${env.base}${manifest.archive.download}`);
  expect(archive.status).toBe(200);
  expect(Buffer.from(await archive.arrayBuffer()).subarray(0, 2).toString('hex')).toBe('1f8b');

  // The fleet API sees the upgraded device online and no longer upgradable, which
  // only holds when the revision the device reports equals the published one.
  await waitFor(async () => {
    const devices = await (await fetch(`${env.base}/api/fleet/devices`, {
      headers: { authorization: `Bearer ${keys.owner}` },
    })).json();
    const device = devices.devices?.[0];
    if (!device) throw Error('no device onboarded');
    if (!device.online) throw Error('device is offline');
    if (device.gatewayUpgradable) throw Error('device still reported upgradable after the upgrade');
    return device;
  }, 'fleet device reporting the published revision', 60_000);
}, 700_000);
