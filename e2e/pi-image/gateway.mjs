// Runs inside the hermetic container. Starts the REAL gateway process against
// the local hub; worker subprocesses inherit PI_CODING_AGENT_DIR so they find
// the fabricated session.
const fs = await import('node:fs');
const { ensureDeviceCredential, Gateway } = await import('/repo/e2e/vendor/hub-fleet-gateway-legacy/index.js');

const url = 'http://127.0.0.1:4000';
const home = '/tmp/gw-home';
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(`${home}/config.yaml`, `hubs:\n  - ${url}\n`);
const { owner } = JSON.parse(fs.readFileSync('/tmp/keys.json', 'utf8'));

// Spec 63 hard cut: a fleet device redeems a single-use enrollment token
// minted by its owner, never the owner API key itself.
const mint = await fetch(`${url}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${owner}` } });
if (!mint.ok) throw Error(`enrollment mint failed (HTTP ${mint.status})`);
const { token } = await mint.json();
await ensureDeviceCredential(home, url, token);
const gateway = new Gateway(home, { retryDelay: () => 5000, log: (line) => console.error('[gateway]', line) });
await gateway.reload();
setInterval(() => {}, 60_000); // Keep the event loop alive.
console.log('[gateway] connected');
