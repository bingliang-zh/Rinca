#!/usr/bin/env node
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { Gateway, ensureDeviceCredential } = require('./index');

async function main() {
  const dir = process.env.HUB_FLEET_GATEWAY_HOME || (process.platform === 'win32'
    ? require('./windows-state').windowsGatewayHome()
    : path.join(os.homedir(), '.hub-fleet-gateway'));
  const [command, url] = process.argv.slice(2);
  if (command === 'enroll' && url) {
    // The enrollment token is a password-class secret and rides stdin
    // (spec 63); it is never retained after the device token is issued.
    let token = '';
    if (!process.stdin.isTTY) { for await (const chunk of process.stdin) token += chunk; }
    await ensureDeviceCredential(dir, url, token.trim());
    console.log('Device enrolled. Add the Hub URL to config.yaml.');
  } else if (command === 'run' && !url) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const pidfile = path.join(dir, 'gateway.pid');
    await fs.writeFile(pidfile, String(process.pid), { mode: 0o600 });
    const gateway = new Gateway(dir);
    try { await gateway.reload(); } catch (error) { gateway.stop(); await fs.rm(pidfile, { force: true }); throw error; }
    const keepAlive = setInterval(() => {}, 60_000);
    process.on('SIGHUP', () => gateway.reload().catch(() => console.error('Configuration reload failed')));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { clearInterval(keepAlive); gateway.stop(); void fs.readFile(pidfile, 'utf8').then(value => value === String(process.pid) ? fs.rm(pidfile, { force: true }) : undefined).catch(() => {}); });
  } else throw Error('Usage: hub-fleet-gateway enroll <hub-url> (enrollment token on stdin) | hub-fleet-gateway run');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
