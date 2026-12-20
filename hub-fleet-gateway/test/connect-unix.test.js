const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const pty = require('node-pty');
const layout = require('../fleet-gateway-manifest');
const bundle = require('../archive');

const source = path.join(__dirname, '..');

/**
 * Publish the real Gateway layout the way a Hub serves it — one manifest, one
 * archive and the update tools the manifest names — and serve the fleet API the
 * installer pairs through, so the connector under test runs its production
 * download and pairing path against localhost.
 */
async function hubFixture(t, home) {
  const bundleDir = path.join(home, 'bundle');
  const staged = path.join(home, 'bundle-source');
  await fs.mkdir(bundleDir, { recursive: true });
  await fs.mkdir(staged, { recursive: true });
  t.after(() => fs.rm(staged, { recursive: true, force: true }));
  for (const member of layout.FLEET_GATEWAY_ARCHIVE_MEMBERS) {
    await fs.copyFile(path.join(source, member.name), path.join(staged, member.name));
  }
  const built = bundle.buildDownload({ sourceDir: staged });
  await fs.writeFile(path.join(bundleDir, 'manifest.json'), JSON.stringify(built.manifest));
  await fs.writeFile(path.join(bundleDir, layout.FLEET_GATEWAY_ARCHIVE_NAME), built.archive);
  for (const name of layout.FLEET_GATEWAY_TOOL_FILES) {
    await fs.copyFile(path.join(staged, name), path.join(bundleDir, name));
  }
  const deviceToken = 'a'.repeat(43);
  const server = http.createServer((req, res) => {
    const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && req.url === '/api/fleet/enroll') return json({ device_token: deviceToken });
    if (req.method === 'POST' && req.url === '/api/fleet/device/unenroll') return json({ ok: true });
    if (req.method === 'GET' && req.url === '/api/fleet/device/transports') return json({ transports: [] });
    const name = new URL(req.url, 'http://127.0.0.1').pathname.split('/').pop();
    if (req.method === 'GET' && ['manifest.json', layout.FLEET_GATEWAY_ARCHIVE_NAME, ...layout.FLEET_GATEWAY_TOOL_FILES].includes(name)) {
      const body = require('node:fs').readFileSync(path.join(bundleDir, name));
      res.writeHead(200, { 'content-length': body.length });
      return res.end(body);
    }
    if (name === 'connect.sh') {
      const prefix = Buffer.from(`export HUB_FLEET_GATEWAY_ORIGIN_B64='${Buffer.from(`http://127.0.0.1:${server.address().port}`).toString('base64')}'\n`);
      const body = Buffer.concat([prefix, require('node:fs').readFileSync(path.join(source, 'connect.sh'))]);
      res.writeHead(200, { 'content-length': body.length });
      return res.end(body);
    }
    return res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { bundleDir, origin: `http://127.0.0.1:${server.address().port}` };
}

async function fixture(t, writable) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-connect-'));
  const prefix = path.join(home, 'npm-global');
  const bin = path.join(home, 'mock-bin');
  const userBin = path.join(home, '.local/bin');
  const state = path.join(home, '.hub-fleet-gateway');
  const { bundleDir, origin } = await hubFixture(t, home);
  await fs.mkdir(bin);
  await fs.mkdir(path.join(prefix, 'bin'), { recursive: true });
  await fs.mkdir(path.join(prefix, 'lib/node_modules'), { recursive: true });
  if (!writable) {
    await fs.chmod(path.join(prefix, 'bin'), 0o555);
    await fs.chmod(path.join(prefix, 'lib/node_modules'), 0o555);
  }
  t.after(async () => {
    await fs.chmod(path.join(prefix, 'bin'), 0o755);
    await fs.chmod(path.join(prefix, 'lib/node_modules'), 0o755);
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.symlink(process.execPath, path.join(bin, 'node'));
  const stub = (name, body) => fs.writeFile(path.join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
  await Promise.all([
    stub('uname', 'echo Linux'),
    stub('sudo', 'echo "Unexpected sudo" >&2; exit 1'),
    // The bundle really downloads, so only the published tools get stubbed: npm
    // installs a fake Pi instead of reaching the registry, and systemctl "runs"
    // the service by reporting the test process as its live pid — the status
    // file is the updater's only liveness signal, and the test outlives systemctl.
    stub('npm', `
case "$1" in
  prefix) echo "$FAKE_PREFIX" ;;
  root) echo "$FAKE_PREFIX/lib/node_modules" ;;
  view) echo 1.0.0 ;;
  install)
    if [[ "$2" == '-g' ]]; then
      printf '%s\\n' "$*" >> "$HOME/install-log"
      target="$FAKE_PREFIX"
      if [[ "\${4:-}" == '--prefix' ]]; then target="$5"; fi
      if [[ ! -w "$target/lib/node_modules" && "$target" == "$FAKE_PREFIX" ]]; then
        echo 'npm ERR! EACCES' >&2; exit 1
      fi
      mkdir -p "$target/bin"
      printf '#!/bin/bash\\ncase "$1" in --version) echo 1.0.0 ;; install) echo "$2" >> "$HOME/install-log" ;; esac\\n' > "$target/bin/pi"
      chmod +x "$target/bin/pi"
    else
      # The staged tree's own dependency install stands in by linking the
      # runtime deps the published Gateway needs, so the pair hook can load
      # the staged index.js without reaching the registry.
      mkdir -p node_modules
      for dep in ws yaml; do
        rm -rf "node_modules/$dep"
        cp -RL "$GATEWAY_TEST_NODE_MODULES/$dep" "node_modules/$dep"
      done
    fi ;;
esac`),
    stub('systemctl', `if [[ "$2" == enable || "$2" == restart ]]; then
  node -e 'require("node:fs").writeFileSync(process.env.HOME + "/.hub-fleet-gateway/service-status.json", JSON.stringify({ pid: Number(process.env.FAKE_LIVE_PID), time: Date.now(), connected: [process.env.FAKE_ORIGIN] }))'
fi`),
    // launchctl is a user-scoped daemon: HOME cannot sandbox it, and on macOS
    // service-install.js would otherwise register, start and boot out the
    // developer's real Fleet Gateway launchd job. The stub keeps the loaded
    // marker in $HOME and reports the test process as the live service.
    stub('launchctl', `
marker="$HOME/.stub-launchd-loaded"
case "$1" in
  bootstrap) touch "$marker" ;;
  print) [[ -f "$marker" ]] || exit 1 ;;
  kickstart)
    node -e 'require("node:fs").writeFileSync(process.env.HOME + "/.hub-fleet-gateway/service-status.json", JSON.stringify({ pid: Number(process.env.FAKE_LIVE_PID), time: Date.now(), connected: [process.env.FAKE_ORIGIN] }))' ;;
  bootout) rm -f "$marker" "$HOME/.hub-fleet-gateway/service-status.json" ;;
  *) exit 0 ;;
esac`),
  ]);
  async function run(...args) {
    const proc = pty.spawn('/bin/bash', [path.join(source, 'connect.sh'), ...args], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        PATH: `${bin}:${prefix}/bin:/usr/bin:/bin`,
        FAKE_PREFIX: prefix,
        FAKE_ORIGIN: origin,
        FAKE_LIVE_PID: String(process.pid),
        GATEWAY_TEST_NODE_MODULES: path.join(source, 'node_modules'),
        // The stub Pi is a shell script, not an npm package; checking that an
        // installed Pi really loads the SDK is pi-path's own test's job.
        GATEWAY_SKIP_PI_CHECK: '1',
        HUB_FLEET_GATEWAY_ORIGIN_B64: Buffer.from(origin).toString('base64'),
      },
    });
    t.after(() => { try { proc.kill(); } catch {} });
    let output = '';
    // The installer separates the one-time enrollment token (embedded by the
    // Hub URL or prompted) from the Pi Hub API key (spec 63).
    const prompts = [['[Y/n]', 'n'], ['Pi working directory', ''], ['Enrollment token for', 'b'.repeat(43)], ['Configure this Hub for local Pi', '']];
    proc.onData(data => {
      output += data;
      if (prompts.length && output.includes(prompts[0][0])) proc.write(prompts.shift()[1] + '\r');
    });
    const { exitCode } = await new Promise(resolve => proc.onExit(resolve));
    assert.equal(exitCode, 0, output);
    return output;
  }
  return { home, prefix, state, userBin, bundleDir, run };
}

const options = { skip: process.platform === 'win32' || process.getuid?.() === 0, timeout: 300000 };
test('connect.sh installs outside a read-only npm prefix and keeps Pi available on upgrade', options, async t => {
  const { home, state, userBin, bundleDir, run } = await fixture(t, false);
  const launcher = path.join(userBin, 'hub-fleet-gateway');
  assert.ok((await run()).includes(`Add ${userBin} to PATH`));
  const installs = await fs.readFile(path.join(home, 'install-log'), 'utf8');
  assert.ok(installs.startsWith(`install -g @earendil-works/pi-coding-agent --prefix ${path.join(home, '.local')}\n`));
  assert.match(installs, /npm:pi-web-access/);
  assert.equal(await fs.readlink(launcher), path.join(state, 'hub-fleet-gateway'));
  // The published layout is what ended up installed, and the download staging is gone.
  const published = JSON.parse(await fs.readFile(path.join(bundleDir, 'manifest.json'), 'utf8'));
  assert.equal(layout.fleetGatewayRevision(state), published.revision);
  await assert.rejects(fs.stat(path.join(state, 'pending')), { code: 'ENOENT' });
  await run('--upgrade-fleet-gateway');
  assert.equal(await fs.readFile(path.join(home, 'install-log'), 'utf8'), installs);
  // The real service installer runs on this machine's platform: systemd on
  // Linux, a launchd agent on macOS. Both keep the definition under $HOME.
  const unit = process.platform === 'darwin'
    ? path.join(home, 'Library/LaunchAgents/com.ai-proxy-hub.fleet-gateway.plist')
    : path.join(home, '.config/systemd/user/com.ai-proxy-hub.fleet-gateway.service');
  assert.ok((await fs.readFile(unit, 'utf8')).includes(`${userBin}"`) || (await fs.readFile(unit, 'utf8')).includes(`${userBin}<`));
  await run('--uninstall');
  await assert.rejects(fs.lstat(launcher), { code: 'ENOENT' });
  await fs.access(path.join(userBin, 'pi'));
});

test('connect.sh still uses a writable npm prefix', options, async t => {
  const { home, prefix, state, run } = await fixture(t, true);
  await run();
  const installs = await fs.readFile(path.join(home, 'install-log'), 'utf8');
  assert.ok(installs.startsWith('install -g @earendil-works/pi-coding-agent\n'));
  assert.equal(await fs.readlink(path.join(prefix, 'bin/hub-fleet-gateway')), path.join(state, 'hub-fleet-gateway'));
});
