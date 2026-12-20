#!/usr/bin/env bash
# Container entrypoint for the hermetic Gateway download/upgrade E2E.
#
# Brings up a fresh hub, installs the Gateway through the real connect.sh with the
# real (shimmed) user service, publishes a new release and upgrades through the real
# installed hub-fleet-gateway command, then leaves everything running so the vitest
# process can assert against the hub and stop the container when done.
# The scenario runs in a child shell whose exit status is published for the vitest
# process; this shell then waits on it, so the container stays alive with every log
# readable while still exiting with the scenario's status when it finishes.
scenario() {
set -uo pipefail
cd /repo
export REPO_ROOT=/repo
export AI_PROXY_HUB_DATA_DIR=/tmp/hub-data
export PI_CODING_AGENT_DIR=/tmp/pi-agent
mkdir -p /tmp/hub-data /tmp/pi-agent /tmp/cwd /root
hub() { curl -fsS --max-time 5 "http://127.0.0.1:4000$1"; }
fail() { echo "E2E FAILED: $1"; tail -40 /tmp/hub*.log /tmp/install-output /tmp/upgrade*.log 2>/dev/null; exit 1; }

echo "=== [1/6] bootstrap hub data and API keys"
pnpm --filter @hub/server exec tsx /repo/e2e/pi-image/bootstrap.mjs || fail "hub bootstrap"
HUB_KEY="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync("/tmp/keys.json","utf8")).owner)')"

echo "=== [2/6] start the real hub server"
pnpm --filter @hub/server exec tsx src/server.ts >/tmp/hub.log 2>&1 &
for _ in $(seq 1 120); do hub /health >/dev/null 2>&1 && break; sleep 1; done
hub /health >/dev/null 2>&1 || fail "hub startup"
hub /downloads/fleet-gateway/manifest.json > /tmp/published-before.json || fail "gateway manifest"
echo "hub is up; publishing gateway revision $(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync("/tmp/published-before.json","utf8")).revision)')"
# Publish releases by changing one shipped Gateway file each time; a real release
# always changes at least one file, and the digest must follow.

echo "=== [3/6] install the Gateway through the real connector"
hub /connect.sh > /tmp/connect.sh || fail "connect.sh download"
# connect.sh refuses to run without a terminal, so install.mjs answers its
# questions through a pty. Pi is already installed and the npm prefix is writable,
# so the package phase is a no-op and the Gateway download is the work under test.
node /repo/e2e/fleet-gateway-upgrade/install.mjs /tmp/connect.sh "$HUB_KEY" /tmp/cwd
[ "$(cat /tmp/install-exit 2>/dev/null)" = 0 ] || fail "connect.sh install"

echo "=== [4/6] verify the installed layout matches what the hub published"
node -e '
const { fleetGatewayRevision } = require("/repo/hub-fleet-gateway/fleet-gateway-manifest");
const revision = fleetGatewayRevision(`${process.env.HOME}/.hub-fleet-gateway`);
const published = JSON.parse(require("node:fs").readFileSync("/tmp/published-before.json", "utf8")).revision;
if (!revision || revision !== published) { console.error(`installed ${revision} !== published ${published}`); process.exit(1); }
require("node:fs").writeFileSync("/tmp/installed-revision", revision);
console.log(`installed gateway revision ${revision}`);
' || fail "installed layout"

publish_release() {   # publish_release <shipped-file> <comment>
  node - "$1" "$2" <<'NODE' || fail "release mutation"
const fs = require('node:fs');
const file = `/repo/hub-fleet-gateway/${process.argv[2]}`;
const original = fs.existsSync(`${file}.e2e-original`) ? fs.readFileSync(`${file}.e2e-original`, 'utf8') : fs.readFileSync(file, 'utf8');
if (!fs.existsSync(`${file}.e2e-original`)) fs.writeFileSync(`${file}.e2e-original`, original);
fs.writeFileSync(file, `${original}\n// E2E: published release changes this shipped Gateway file (${process.argv[3]}).\n`);
NODE
}
# A release whose Gateway crashes on startup: the service dies immediately, so
# the update gets as far as "start the service" and only then finds nothing runs.
publish_crashing_release() {   # publish_crashing_release <marker-comment>
  node - "$1" <<'NODE' || fail "crashing release mutation"
const fs = require('node:fs');
const file = '/repo/hub-fleet-gateway/service.js';
const original = fs.existsSync(`${file}.e2e-original`) ? fs.readFileSync(`${file}.e2e-original`, 'utf8') : fs.readFileSync(file, 'utf8');
if (!fs.existsSync(`${file}.e2e-original`)) fs.writeFileSync(`${file}.e2e-original`, original);
fs.writeFileSync(file, `// E2E (${process.argv[2]}): this release's service cannot start.\nconsole.error('the gateway cannot start'); process.exit(1);\n${original}`);
NODE
}
restore_release() {   # put every mutated shipped file back and publish a new digest
  for file in /repo/hub-fleet-gateway/*.e2e-original; do
    [ -e "$file" ] || continue
    mv -f "$file" "${file%.e2e-original}"
  done
  # Restoring produces the first release's digest again, so mark one file to keep
  # the "fixed" release distinct from every release before it.
  publish_release cli.js fixed
}
restart_hub() {   # restart hub so it rebuilds (and re-signs) the published bundle
  pkill -f 'tsx src/server.ts' 2>/dev/null
  for _ in $(seq 1 30); do hub /health >/dev/null 2>&1 || break; sleep 1; done
  ( cd /repo && pnpm --filter @hub/server exec tsx src/server.ts > "$1" 2>&1 ) &
  for _ in $(seq 1 120); do hub /health >/dev/null 2>&1 && break; sleep 1; done
}

echo "=== [5/6] publish a new release (one shipped file changed) with its hub restart"
publish_release cli.js first
restart_hub /tmp/hub2.log
hub /downloads/fleet-gateway/manifest.json > /tmp/published-after.json || fail "hub restart"
node -e '
const before = JSON.parse(require("node:fs").readFileSync("/tmp/published-before.json","utf8")).revision;
const after = JSON.parse(require("node:fs").readFileSync("/tmp/published-after.json","utf8")).revision;
if (before === after) { console.error("the hub still publishes the previous revision"); process.exit(1); }
' || fail "new published revision"
echo "hub now publishes a new revision"

echo "=== [6/6] upgrade with the installed hub-fleet-gateway command"
"$HOME/.hub-fleet-gateway/hub-fleet-gateway" upgrade --origin http://127.0.0.1:4000 > /tmp/upgrade.log 2>&1 \
  || { tail -40 /tmp/upgrade.log; fail "hub-fleet-gateway upgrade"; }
node -e '
const { fleetGatewayRevision } = require("/repo/hub-fleet-gateway/fleet-gateway-manifest");
const revision = fleetGatewayRevision(`${process.env.HOME}/.hub-fleet-gateway`);
const published = JSON.parse(require("node:fs").readFileSync("/tmp/published-after.json","utf8")).revision;
if (revision !== published) { console.error(`after upgrade ${revision} !== published ${published}`); process.exit(1); }
require("node:fs").writeFileSync("/tmp/upgraded-revision", revision);
console.log(`upgraded gateway revision ${revision}`);
' || fail "upgraded layout"
echo "=== [7/9] the running service reports itself through hub-fleet-gateway status"
for _ in $(seq 1 60); do
  "$HOME/.hub-fleet-gateway/hub-fleet-gateway" status > /tmp/status.log 2>&1 || true
  grep -E 'Connected Hubs: .*127\.0\.0\.1:4000' /tmp/status.log >/dev/null && break
  sleep 1
done
grep -E 'Status: .*running' /tmp/status.log >/dev/null || fail "hub-fleet-gateway status (not running)"
grep -E 'Connected Hubs: .*127\.0\.0\.1:4000' /tmp/status.log >/dev/null || fail "hub-fleet-gateway status (not connected)"
node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync("/tmp/published-after.json","utf8")).revision)' > /tmp/previous-revision

echo "=== [8/9] a release whose service cannot start rolls back to the running one"
publish_crashing_release broken
restart_hub /tmp/hub3.log
hub /downloads/fleet-gateway/manifest.json > /tmp/published-broken.json || fail "hub restart (broken release)"
"$HOME/.hub-fleet-gateway/hub-fleet-gateway" upgrade --origin http://127.0.0.1:4000 > /tmp/upgrade-broken.log 2>&1
[ "$?" != 0 ] || fail "an update whose service never ran must not report success"
node -e '
const { fleetGatewayRevision } = require("/repo/hub-fleet-gateway/fleet-gateway-manifest");
const revision = fleetGatewayRevision(`${process.env.HOME}/.hub-fleet-gateway`);
const previous = require("node:fs").readFileSync("/tmp/previous-revision", "utf8").trim();
const broken = JSON.parse(require("node:fs").readFileSync("/tmp/published-broken.json","utf8")).revision;
if (revision !== previous || revision === broken) { console.error(`after rollback ${revision}, expected ${previous}`); process.exit(1); }
' || fail "rollback layout"
# The rollback is not a dead installation: the restored service runs and reconnects,
# proven through the installed CLI.
for _ in $(seq 1 60); do
  "$HOME/.hub-fleet-gateway/hub-fleet-gateway" status > /tmp/status-after-rollback.log 2>&1 || true
  grep -E 'Connected Hubs: .*127\.0\.0\.1:4000' /tmp/status-after-rollback.log >/dev/null && break
  sleep 1
done
grep -E 'Status: .*running' /tmp/status-after-rollback.log >/dev/null || fail "status after rollback (not running)"
grep -E 'Connected Hubs: .*127\.0\.0\.1:4000' /tmp/status-after-rollback.log >/dev/null \
  || fail "status after rollback (not connected)"

echo "=== [9/9] publishing a fixed release lets the same command succeed"
restore_release
restart_hub /tmp/hub4.log
hub /downloads/fleet-gateway/manifest.json > /tmp/published-fixed.json || fail "hub restart (fixed release)"
node -e '
const revisions = ["before", "after", "broken"].map(name => JSON.parse(require("node:fs").readFileSync("/tmp/published-" + name + ".json", "utf8")).revision);
const fixed = JSON.parse(require("node:fs").readFileSync("/tmp/published-fixed.json", "utf8")).revision;
if (revisions.includes(fixed)) { console.error("the fixed release repeats an earlier layout"); process.exit(1); }
' || fail "fixed published revision"
"$HOME/.hub-fleet-gateway/hub-fleet-gateway" upgrade --origin http://127.0.0.1:4000 > /tmp/upgrade-retry.log 2>&1 \
  || { tail -40 /tmp/upgrade-retry.log; fail "upgraded after rollback"; }
node -e '
const { fleetGatewayRevision } = require("/repo/hub-fleet-gateway/fleet-gateway-manifest");
const revision = fleetGatewayRevision(`${process.env.HOME}/.hub-fleet-gateway`);
const published = JSON.parse(require("node:fs").readFileSync("/tmp/published-fixed.json","utf8")).revision;
if (revision !== published) { console.error(`after retry ${revision} !== published ${published}`); process.exit(1); }
require("node:fs").writeFileSync("/tmp/retried-revision", revision);
' || fail "upgraded layout (retry)"

echo "environment ready"
}
# Run in the background and wait: the hub keeps serving for the vitest assertions,
# and the published status file tells the harness whether the scenario already
# failed, so a failure is reported with its logs instead of as a hung wait.
scenario > /tmp/entrypoint.log 2>&1 &
scenario_pid=$!
( wait "$scenario_pid"; echo "$?" > /tmp/scenario-status; exec tail -f /dev/null ) &
wait
