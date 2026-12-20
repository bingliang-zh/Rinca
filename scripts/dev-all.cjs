#!/usr/bin/env node
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
function port(name, fallback) {
  const value = process.env[name] || String(fallback);
  if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) throw Error(`${name} must be a port between 1024 and 65535`);
  return value;
}
const hub = port('HUB_DEBUG_PORT', 4100), app = port('HUB_DEBUG_APP_PORT', 5180), admin = port('HUB_DEBUG_ADMIN_PORT', 5181), storybook = port('HUB_DEBUG_STORYBOOK_PORT', 6006);
if (new Set([hub, app, admin, storybook].map(Number)).size !== 4) throw Error('Debug ports must be distinct');
const debugDir = path.join(root, '.runtime', 'debug', hub);
const env = { ...process.env, AI_PROXY_HUB_DATA_DIR: path.join(debugDir, 'hub'), HUB_FLEET_GATEWAY_HOME: path.join(debugDir, 'gateway'),
  HUB_DEBUG_PORT: hub, HUB_DEBUG_APP_PORT: app, HUB_DEBUG_ADMIN_PORT: admin, HUB_DEBUG_ORIGIN: `http://127.0.0.1:${hub}`, TRUSTED_LAN_MODE: '1', DEV_PROXY: '1',
  APP_VITE_URL: `http://127.0.0.1:${app}`, ADMIN_VITE_URL: `http://127.0.0.1:${admin}` };

async function ensureFreePorts() {
  const servers = [];
  try {
    for (const number of [hub, app, admin, storybook]) {
      const server = net.createServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(Number(number), '127.0.0.1', resolve); });
      servers.push(server);
    }
  } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
}
async function main() {
await ensureFreePorts();
const storybookDir = path.join(root, 'mock/workspace');
const storybookCli = path.join(storybookDir, 'node_modules/storybook/dist/bin/dispatcher.js');
if (!existsSync(storybookCli)) throw Error('Storybook dependencies are missing; run pnpm install at the repo root');
for (const name of ['@hub/agent-contract', '@hub/proto']) {
  const result = spawnSync('pnpm', ['--filter', name, 'generate'], { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) { console.error(`[debug] Failed to generate ${name}`); process.exit(result.status || 1); }
}
const children = new Set();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch {}
  }
  if (!children.size) process.exit(code);
  const timer = setTimeout(() => process.exit(code), 3000); timer.unref();
  process.exitCode = code;
}
function run(script, args, cwd = root) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: 'inherit' });
  children.add(child);
  child.on('error', error => { console.error(`[debug] ${error.message}`); stop(1); });
  child.on('exit', code => { children.delete(child); if (!stopping) { console.error(`[debug] Process exited (${code ?? 'signal'})`); stop(code || 1); } });
}
const tsx = require.resolve('tsx/cli', { paths: [path.join(root, 'server')] });
const vite = path.join(root, 'web/app/node_modules/vite/bin/vite.js');
run(tsx, ['watch', 'scripts/debug-hub.ts']);
run(tsx, ['watch', '--include', 'hub-fleet-gateway/**/*.js', '--include', 'hub-fleet-gateway/**/*.mjs', 'scripts/debug-fleet-gateway.cjs']);
run(vite, ['--host', '127.0.0.1', '--port', app, '--strictPort'], path.join(root, 'web/app'));
run(vite, ['--host', '127.0.0.1', '--port', admin, '--strictPort'], path.join(root, 'web/admin'));
run(storybookCli, ['dev', '-p', storybook, '--host', '127.0.0.1', '--no-open', '--ci'], storybookDir);
run(path.join(root, 'scripts/watch-generated.cjs'), []);
console.log(`[debug] Open ${env.HUB_DEBUG_ORIGIN}/app/fleet`);
console.log(`[debug] Storybook: http://127.0.0.1:${storybook}`);
console.log(`[debug] Data: ${debugDir}. Press Ctrl+C to stop.`);
process.once('SIGINT', () => stop(0));
process.once('SIGTERM', () => stop(0));
}
main().catch(error => { console.error(`[debug] ${error.message}`); process.exitCode = 1; });
