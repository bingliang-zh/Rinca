'use strict';

const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { homedir } = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

// First advertised route wins for each Hub provider/model pair.
const routes = new Map([
  ['/responses', ['responses', 'openai-responses', '/v1']],
  ['/messages', ['messages', 'anthropic-messages', '']],
  ['/chat/completions', ['chat', 'openai-completions', '/v1']],
]);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function hubOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Invalid Hub URL');
  return url.origin;
}

async function catalog(url, key) {
  if (!/^[!-~]+$/.test(key)) throw Error('Pi setup requires a Hub API key. A saved device token cannot be used.');
  const body = await new Promise((resolve, reject) => {
    const fail = () => reject(Error('Model catalog request failed; check curl and the Hub connection.'));
    const curl = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-q', '-sS', '--globoff', '--max-time', '20', '--header', '@-', '--write-out', '\n%{http_code}', `${url}/api/v1/models`], { stdio: ['pipe', 'pipe', 'ignore'] });
    let size = 0;
    const chunks = [];
    curl.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) { curl.kill(); fail(); } else chunks.push(chunk);
    });
    curl.on('error', fail);
    curl.stdin.on('error', fail);
    curl.on('close', status => status === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : fail());
    curl.stdin.end(`Authorization: Bearer ${key}\n`);
  });
  const cut = body.lastIndexOf('\n');
  const status = body.slice(cut + 1);
  if (status !== '200') throw Error(`Model catalog request failed${/^\d{3}$/.test(status) ? ` (HTTP ${status})` : ''}.`);
  try { return JSON.parse(body.slice(0, cut)); } catch { throw Error('Hub returned invalid model catalog JSON.'); }
}

function modelMetadata(row, provider, route) {
  const supports = row.capabilities?.supports || {};
  const endpointEffort = supports.reasoning_effort_by_endpoint;
  const advertised = isObject(endpointEffort) ? endpointEffort[route] : row.supported_reasoning_levels ?? supports.reasoning_effort;
  const efforts = Array.isArray(advertised) ? advertised.map(e => typeof e === 'string' ? e : e?.effort) : [];
  const settings = { id: row.id };
  const image = supports.input_images_by_endpoint?.[route] ?? supports.input_images;
  if (image === true) settings.input = ['text', 'image'];
  const positiveInteger = n => Number.isSafeInteger(n) && n > 0;
  const contextWindow = [row.context_length, row.context_window, row.max_model_len].find(positiveInteger);
  const maxTokens = [row.capabilities?.limits?.max_output_tokens, row.limits?.max_output_tokens].find(positiveInteger);
  if (contextWindow) settings.contextWindow = contextWindow;
  if (maxTokens) settings.maxTokens = maxTokens;
  const levels = Object.fromEntries(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(level => [level, efforts.includes(level) ? level : null]));
  if (Object.values(levels).some(Boolean)) {
    settings.reasoning = true;
    levels.off = route !== '/messages' || provider === 'deepseek' || efforts.includes('none') ? 'none' : null;
    settings.thinkingLevelMap = levels;
    if (route === '/chat/completions') settings.compat = { supportsReasoningEffort: true, ...(provider === 'deepseek' ? { thinkingFormat: 'deepseek' } : {}) };
    if (route === '/messages' && ['self-host', 'deepseek'].includes(provider)) settings.compat = { forceAdaptiveThinking: true };
  }
  return settings;
}

function buildProviders(url, payload) {
  const providers = new Map();
  const selected = new Set();
  if (!Array.isArray(payload?.data)) throw Error('Invalid Hub model catalog.');
  for (const [route, [suffix, api, tail]] of routes) {
    for (const row of payload.data) {
      const name = row?.provider;
      if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(name) || typeof row.id !== 'string' || !row.id.trim()) continue;
      const modelKey = `${name}:${row.id}`;
      if (selected.has(modelKey) || !Array.isArray(row.supported_endpoints)
          || !row.supported_endpoints.some(endpoint => isObject(endpoint) && endpoint.path === route)) continue;
      selected.add(modelKey);
      const id = `${name}-${suffix}`;
      if (!providers.has(id)) providers.set(id, { name: `${name} / ${suffix}`, baseUrl: `${url}/api/${name}${tail}`, api, authHeader: true, models: [] });
      providers.get(id).models.push(modelMetadata(row, name, route));
    }
  }
  if (!providers.size) throw Error('This key has no compatible model endpoints on this Hub.');
  return Object.fromEntries(providers);
}

async function readConfig(dir, name) {
  const file = path.join(dir, name);
  let bytes;
  try {
    if (!(await fs.lstat(file)).isFile()) throw Error(`Refusing to replace non-regular file: ${file}`);
    bytes = await fs.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { file, doc: {} };
    throw error;
  }
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw Error(`Invalid JSON in ${file}`); }
  if (!isObject(doc)) throw Error(`Expected a JSON object in ${file}`);
  return { file, doc, bytes };
}

function isLegacy(id, provider) {
  if (!id.startsWith('hub-preview-') || !isObject(provider)) return false;
  for (const [suffix, api, tail] of routes.values()) {
    if (!id.endsWith(`-${suffix}`) || provider.api !== api) continue;
    const name = id.slice('hub-preview-'.length, -(suffix.length + 1));
    try { return provider.name === `AI Preview / ${name} / ${suffix}` && new URL(provider.baseUrl).pathname === `/api/${name}${tail}`; } catch { return false; }
  }
  return false;
}

async function importPiProviders(raw, key, { dir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent'), confirmSwitch = async () => false } = {}) {
  const url = hubOrigin(raw);
  if (dir.startsWith('~/')) dir = path.join(homedir(), dir.slice(2));
  const names = ['models.json', 'auth.json', 'hub-models-managed.json'];
  const [models, auth, manifest] = await Promise.all(names.map(name => readConfig(dir, name)));
  const existing = models.doc.providers ?? {};
  if (!isObject(existing)) throw Error('Invalid providers object in Pi models.json.');
  const owned = new Set(Object.keys(manifest.doc).filter(id => !Object.hasOwn(existing, id) || existing[id]?.baseUrl === manifest.doc[id]));
  for (const [id, provider] of Object.entries(existing)) if (isLegacy(id, provider)) owned.add(id);
  const otherHubs = [...new Set([...owned].map(id => {
    try { return new URL(existing[id]?.baseUrl ?? manifest.doc[id]).origin; } catch { return null; }
  }).filter(old => old && old !== url))];
  if (otherHubs.length && !await confirmSwitch(otherHubs, url)) return { skipped: true };
  const providers = buildProviders(url, await catalog(url, key.trim()));
  const ids = Object.keys(providers);
  const conflicts = ids.filter(id => !owned.has(id) && (Object.hasOwn(existing, id) || Object.hasOwn(auth.doc, id)));
  if (conflicts.length) throw Error(`Existing Pi provider IDs would be overwritten: ${conflicts.join(', ')}`);
  const preserve = doc => Object.fromEntries(Object.entries(doc).filter(([id]) => !owned.has(id)));
  const secrets = Object.fromEntries(ids.map(id => [id, { type: 'api_key', key: key.trim() }]));
  const state = Object.fromEntries(ids.map(id => [id, providers[id].baseUrl]));
  const changes = [[auth, { ...preserve(auth.doc), ...secrets }],
    [models, { ...models.doc, providers: { ...preserve(existing), ...providers } }], [manifest, state]]
    .filter(([entry, doc]) => entry.bytes?.toString('utf8') !== json(doc));
  let backup;
  if (changes.length) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (changes.some(([entry]) => entry.bytes)) {
      backup = await fs.mkdtemp(path.join(dir, 'hub-models-backup-'));
      for (const [entry] of changes) if (entry.bytes) await fs.writeFile(path.join(backup, path.basename(entry.file)), entry.bytes, { mode: 0o600 });
    }
    const staged = [];
    try {
      for (const [entry, doc] of changes) {
        const temp = `${entry.file}.${randomUUID()}.tmp`;
        staged.push([temp, entry.file]);
        await fs.writeFile(temp, json(doc), { mode: 0o600, flag: 'wx' });
      }
      for (const [temp, file] of staged) await fs.rename(temp, file);
    } finally { await Promise.all(staged.map(([temp]) => fs.rm(temp, { force: true }))); }
  }
  await fs.chmod(auth.file, 0o600);
  return { providers: ids.length, models: Object.values(providers).reduce((sum, p) => sum + p.models.length, 0), backup };
}

async function askSwitch(old, url) {
  const prompt = `Replace local Pi providers from ${old.join(', ')} with ${url}? [y/N] `;
  if (process.platform === 'win32') {
    if (!process.stdin.isTTY) return false;
    const terminal = require('node:readline/promises').createInterface({ input: process.stdin, output: process.stderr });
    try { return /^y(?:es)?$/i.test((await terminal.question(prompt)).trim()); }
    finally { terminal.close(); }
  }
  const tty = await fs.open('/dev/tty', 'r+').catch(() => null);
  if (!tty) return false;
  try {
    await tty.write(prompt);
    const input = Buffer.alloc(1024);
    const { bytesRead } = await tty.read(input, 0, input.length, null);
    return /^y(?:es)?$/i.test(input.toString('utf8', 0, bytesRead).trim());
  } finally { await tty.close(); }
}

async function configurePi(raw, key) {
  if (!key.trim()) throw Error('Pi setup requires a Hub API key; the existing device credential is only for Fleet.');
  if (hubOrigin(raw).startsWith('http://')) console.error('Warning: HTTP sends your Hub API key unencrypted. Use it only on a trusted network.');
  const result = await importPiProviders(raw, key, { confirmSwitch: askSwitch });
  if (result.skipped) { console.log('Local Pi configuration was not changed.'); return; }
  if (result.backup) console.log(`Pi backup (may contain credentials): ${result.backup}`);
  console.log(`Configured ${result.models} model entries across ${result.providers} Pi providers. Run pi --list-models to verify.`);
}

/** Prompt once on the terminal without echoing; a piped stdin is read raw. */
async function readSecret(prompt) {
  const input = process.stdin;
  if (!input.isTTY) {
    let text = ''; for await (const chunk of input) text += chunk;
    return text;
  }
  const original = input.isRaw;
  try {
    input.setRawMode(true);
    if (!input.isRaw) throw Error('Cannot disable terminal echo; no secret was read.');
    readline.emitKeypressEvents(input);
    return await new Promise((resolve, reject) => {
      let value = '';
      const handle = (text, key) => {
        if (key.ctrl && ['c', 'd'].includes(key.name)) {
          input.off('keypress', handle); reject(Error(`${prompt.trimEnd()} cancelled.`));
        } else if (key.name === 'return' || key.name === 'enter') {
          input.off('keypress', handle); resolve(value);
        } else if (key.name === 'backspace') value = value.slice(0, -1);
        else if (!key.ctrl && !key.meta && text && /^[!-~]+$/.test(text)) value += text;
      };
      process.stderr.write(prompt);
      input.on('keypress', handle);
      input.resume();
    });
  } finally {
    input.setRawMode(original);
    input.pause();
    process.stderr.write('\n');
  }
}

async function readKey(url) {
  return readSecret(`Hub API key for ${url}: `);
}

module.exports = { configurePi, importPiProviders, readKey, readSecret };
if (require.main === module) {
  (async () => {
    const [raw] = process.argv.slice(2);
    if (!raw || process.argv.length !== 3) throw Error('Usage: node pi-provider.js <hub-url>');
    const url = hubOrigin(raw);
    await configurePi(url, await readKey(url));
  })().catch(error => { console.error(`Pi provider setup: ${error.message}`); process.exitCode = 1; });
}
