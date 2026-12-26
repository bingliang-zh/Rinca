// Run inside the production Hub, using only this instance's mounted files.
// Never print addresses, node keys, tokens, error bodies or raw exceptions.
const { readFileSync } = require('node:fs');
const { isIPv4 } = require('node:net');
const env = process.env;
function tailnetIPv4(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}
let phase = 'local Hub health';
async function get(url, headers = {}) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error();
  return response.json();
}

(async () => {
  if ((await get('http://127.0.0.1:4000/health')).ok !== true) throw new Error();
  console.log('Local Hub health: ok');
  phase = 'Headscale configuration';
  const legacy = process.argv[2] === 'predeploy' && !env.HUB_HEADSCALE_API_URL && !!env.DEVICE_COMPAT_HEADSCALE_API_URL;
  const prefix = legacy ? 'DEVICE_COMPAT_HEADSCALE_' : 'HUB_HEADSCALE_';
  const api = env[prefix + 'API_URL'];
  const login = env[prefix + 'LOGIN_URL'];
  const file = env[prefix + 'TOKEN_FILE'];
  const embedded = env.HUB_DEVICE_LISTEN_PORT || env.HUB_ENGINE_LINK_PORT || env.DEVICE_COMPAT_LINK_PORT;
  if (env.TRUSTED_LAN_MODE === '1' && !api && !login && !file && !embedded) return;
  if (!api || !login || !file || env.TRUSTED_LAN_MODE === '1' || new URL(login).protocol !== 'https:') throw new Error();
  phase = 'Headscale HTTPS';
  if (!(await get(new URL('/key?v=130', login).href)).publicKey) throw new Error();
  phase = 'Headscale management API';
  const token = readFileSync(file, 'utf8').trim();
  if (!token) throw new Error();
  const inventory = async () => {
    const { nodes } = await get(new URL('/api/v1/node', api).href, { Authorization: `Bearer ${token}` });
    if (!Array.isArray(nodes)) throw new Error();
    return nodes;
  };
  let nodes = await inventory();
  console.log('Headscale HTTPS and management: ok');
  if (embedded) {
    phase = 'online Hub Tailnet node';
    const base = env.AI_PROXY_HUB_DATA_DIR || '/app/server/data';
    const path = env.HUB_ENGINE_INSTANCE_ID_FILE || `${base}/${legacy ? 'compat' : 'hub-engine-daemon'}/hub-instance-id`;
    const id = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error();
    const tag = env.HUB_HEADSCALE_HUB_TAG || 'tag:hub';
    // Legacy links have an instance-specific name but no configured Hub tag.
    for (let left = process.argv[2] === 'postdeploy' ? 30 : 0; ; left--) {
      const matches = nodes.filter(n => n.name === `compat-${id}` && n.online === true && !n.loggedOut
        && (legacy || n.tags?.includes(tag)));
      if (matches.length === 1 && matches[0].ipAddresses?.filter(tailnetIPv4).length === 1) break;
      if (!left || matches.length > 1) throw new Error();
      await new Promise(resolve => setTimeout(resolve, 2000));
      nodes = await inventory();
    }
    console.log('Hub Tailnet node: online');
  }
  for (const [kind, match] of [['Engine', tag => tag === env[prefix + 'TAG']], ['Fleet', tag => tag.startsWith('tag:fleet-')]]) {
    const peers = nodes.filter(n => Array.isArray(n.tags) && n.tags.some(tag => typeof tag === 'string' && match(tag)));
    console.log(`${kind} Tailnet nodes online (informational): ${peers.filter(n => n.online).length}/${peers.length}`);
  }
})().catch(() => {
  console.error(`Failed deployment check: ${phase}.`);
  process.exitCode = 1;
});
