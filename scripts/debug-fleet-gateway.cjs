'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const YAML = require('../gateway/node_modules/yaml');
const { Gateway, ensureDeviceCredential } = require('../gateway');

const dir = process.env.HUB_FLEET_GATEWAY_HOME;
const origin = process.env.HUB_DEBUG_ORIGIN;
let gateway, stopped = false;
async function main() {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'config.yaml'), YAML.stringify({ hubs: [origin], default_working_directory: os.homedir() }), { mode: 0o600 });
  while (!stopped) {
    try {
      const file = path.join(dir, 'credentials.yaml');
      let saved = {};
      try { saved = YAML.parse(await fs.readFile(file, 'utf8')) || {}; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (saved[origin]) {
        const response = await fetch(`${origin}/api/fleet/device/transports`, { headers: { Authorization: `Bearer ${saved[origin]}` }, signal: AbortSignal.timeout(3000) });
        if (response.status === 401) { delete saved[origin]; await fs.writeFile(file, YAML.stringify(saved), { mode: 0o600 }); }
        else if (!response.ok) throw Error(`Hub returned HTTP ${response.status}`);
      }
      if (!saved[origin]) await ensureDeviceCredential(dir, origin, '');
      gateway = new Gateway(dir, { log: message => console.log(`[debug-gateway] ${message}`) });
      await gateway.reload();
      return;
    } catch (error) {
      gateway?.stop(); gateway = undefined;
      console.error(`[debug-gateway] Waiting for Hub: ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; gateway?.stop(); process.exit(0); });
main().catch(error => { console.error(`[debug-gateway] ${error.message}`); process.exitCode = 1; });
