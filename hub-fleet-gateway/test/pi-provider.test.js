const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { importPiProviders } = require('../pi-provider');

test('imports one preferred endpoint per provider/model and preserves unrelated and foreign Hub settings', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-pi-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const model = (provider, id, ...endpoints) => ({ provider, id,
    supported_endpoints: endpoints.map(path => ({ path })),
    capabilities: { supports: { reasoning_effort_by_endpoint: {
      '/chat/completions': ['high', 'max'], '/messages': [], '/responses': ['xhigh'],
    } } },
  });
  const records = [
    model('deepseek', 'shared', '/chat/completions', '/messages'),
    model('deepseek', 'messages-only-choice', '/chat/completions', '/messages'),
    model('deepseek', 'chat-only', '/chat/completions'),
    model('deepseek', 'shared', '/responses'),
    model('azure', 'shared', '/chat/completions', '/messages', '/responses'),
    model('azure', 'unsupported', '/embeddings'),
  ];
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/v1/models' || req.headers.authorization !== 'Bearer fixture-test') {
      res.writeHead(403).end(); return;
    }
    res.end(JSON.stringify({ data: records }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const hub = `http://127.0.0.1:${server.address().port}`;
  const modelsPath = path.join(dir, 'models.json');
  const authPath = path.join(dir, 'auth.json');
  const managedPath = path.join(dir, 'hub-models-managed.json');
  const prior = { providers: { unrelated: { baseUrl: 'https://manual.example' },
    'deepseek-chat': { baseUrl: 'https://old.example/api/deepseek/v1' } } };
  await fs.writeFile(modelsPath, JSON.stringify(prior));
  await fs.writeFile(managedPath, JSON.stringify({ 'deepseek-chat': prior.providers['deepseek-chat'].baseUrl }));
  await fs.writeFile(authPath, JSON.stringify({ unrelated: { key: 'preserved' } }));
  assert.equal((await importPiProviders(hub, 'fixture-test', { dir, confirmSwitch: async () => false })).skipped, true);
  assert.deepEqual(JSON.parse(await fs.readFile(modelsPath)), prior);
  // Simulate an earlier install with a redundant Azure Chat group on this Hub.
  const oldChatUrl = `${hub}/api/azure/v1`;
  await fs.writeFile(modelsPath, JSON.stringify({ providers: { ...prior.providers,
    'azure-chat': { baseUrl: oldChatUrl, models: [{ id: 'shared' }] },
  } }));
  await fs.writeFile(managedPath, JSON.stringify({ 'deepseek-chat': prior.providers['deepseek-chat'].baseUrl, 'azure-chat': oldChatUrl }));
  await fs.writeFile(authPath, JSON.stringify({ unrelated: { key: 'preserved' }, 'azure-chat': { key: 'stale' } }));
  const { models: count, providers, backup } = await importPiProviders(hub, 'fixture-test', { dir, confirmSwitch: async () => true });
  assert.equal(count, 4);
  assert.equal(providers, 4);
  const models = JSON.parse(await fs.readFile(modelsPath)).providers;
  assert.deepEqual(models.unrelated, prior.providers.unrelated);
  assert.deepEqual(Object.fromEntries(Object.entries(models).filter(([id]) => id !== 'unrelated')
    .map(([id, provider]) => [id, provider.models.map(model => model.id)])), {
    'deepseek-responses': ['shared'], 'deepseek-messages': ['messages-only-choice'],
    'deepseek-chat': ['chat-only'], 'azure-responses': ['shared'],
  });
  assert.equal(models['deepseek-responses'].api, 'openai-responses');
  assert.equal(models['deepseek-responses'].models[0].thinkingLevelMap.xhigh, 'xhigh');
  assert.equal(models['deepseek-responses'].models[0].thinkingLevelMap.max, null);
  assert.equal(models['deepseek-chat'].models[0].thinkingLevelMap.max, 'max');
  assert.equal(models['deepseek-messages'].baseUrl, `${hub}/api/deepseek`);
  assert.equal(models['deepseek-messages'].models[0].reasoning, undefined);
  assert.doesNotMatch(await fs.readFile(modelsPath, 'utf8'), /fixture-test/);
  const auth = JSON.parse(await fs.readFile(authPath));
  assert.equal(auth['deepseek-chat'].key, 'fixture-test');
  assert.equal(auth['azure-chat'], undefined);
  assert.equal(JSON.parse(await fs.readFile(managedPath))['azure-chat'], undefined);
  assert.equal((await importPiProviders(hub, 'fixture-test', { dir })).backup, undefined);
  assert.equal((await fs.stat(authPath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(backup, 'auth.json'))).mode & 0o777, 0o600);
  models['deepseek-chat'].baseUrl = 'https://manual.example';
  await fs.writeFile(modelsPath, JSON.stringify({ providers: models }));
  const authBefore = await fs.readFile(authPath, 'utf8');
  await assert.rejects(importPiProviders(hub, 'fixture-test', { dir }), /would be overwritten: deepseek-chat/);
  assert.equal(await fs.readFile(authPath, 'utf8'), authBefore);
});
