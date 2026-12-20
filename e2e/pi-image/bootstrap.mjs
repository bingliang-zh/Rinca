// Runs inside the hermetic container. Creates a fresh hub data directory,
// credentials and two API keys (owner + stranger) for the E2E.
process.env.AI_PROXY_HUB_DATA_DIR = '/tmp/hub-data';

const fs = await import('node:fs');
const { DatabaseSync } = await import('node:sqlite');

fs.mkdirSync('/tmp/hub-data', { recursive: true });
new DatabaseSync('/tmp/hub-data/hub.db').close();
const { hashPassword } = await import('/repo/server/src/security.ts');
fs.writeFileSync('/tmp/hub-data/credentials.json', JSON.stringify({
  adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1,
}));
const { createKey } = await import('/repo/server/src/auth.ts');
fs.writeFileSync('/tmp/keys.json', JSON.stringify({
  owner: createKey('e2e-owner').key,
  stranger: createKey('e2e-stranger').key,
}));
console.log('[bootstrap] hub data directory and API keys ready');
