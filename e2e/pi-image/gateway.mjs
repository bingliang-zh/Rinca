// Runs inside the hermetic container. Starts the REAL gateway process against
// the local hub; worker subprocesses inherit PI_CODING_AGENT_DIR so they find
// the fabricated session.
const fs = await import('node:fs');
const { ensureDeviceCredential, Gateway } = await import('/repo/e2e/vendor/hub-fleet-gateway-legacy/index.js');

const url = 'http://127.0.0.1:4000';
const home = '/tmp/gw-home';
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(`${home}/config.yaml`, `hubs:\n  - ${url}\n`);
// This container Hub runs auth-off (spec 63): enrollment is credential-free
// and binds the device to the Hub's trusted-LAN identity — the same
// identity the SPA browses as when it drops ?key=.
await ensureDeviceCredential(home, url, '');
const gateway = new Gateway(home, { retryDelay: () => 5000, log: (line) => console.error('[gateway]', line) });
await gateway.reload();
setInterval(() => {}, 60_000); // Keep the event loop alive.
console.log('[gateway] connected');
