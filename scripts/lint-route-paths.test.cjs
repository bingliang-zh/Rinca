const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { declarations, routeCalls, collectRoutes, violations } = require('./lint-route-paths.cjs');

test('checks recursive sort and literal path declarations', () => {
  const ok = declarations("export const paths = { agent: { chat: '/api/agent/c', models: '/api/agent/m' }, page: '/p' } as const;", 'paths.ts');
  assert.equal(ok.errors.length, 0);
  assert.deepEqual([...ok.paths], ['agent.chat', 'agent.models', 'page']);
  const bad = declarations("export const paths = { z: '/z', a: { z: '/api/a/z', a: '/api/a/a' } } as const;", 'paths.ts');
  assert.equal(bad.errors.length, 2);
});

test('checks path origins and arrays, skips middleware-only use and setting reads', () => {
  const file = '/project/server.ts', definitions = '/project/paths.ts';
  const code = `import { paths as p } from './paths';
    const app = express(); const router = Router();
    app.get(p.agent.chat, handler); app.use([p.agent.chat, p.agent.models], handler);
    app.use(handler); app.use(express.json()); app.get('env');
    app.get('/page', handler); router.post(p.agent.missing, handler);
    app.use('/api', handler); router.get(other.agent.chat, handler);`;
  const errors = routeCalls(code, file, new Set(['agent.chat', 'agent.models']), definitions);
  assert.equal(errors.length, 4);
  assert.match(errors.join('\n'), /GET '\/page'/);
  assert.match(errors.join('\n'), /POST p\.agent\.missing/);
  assert.match(errors.join('\n'), /USE '\/api'/);
});

test('detects direct and mounted routes, including new methods', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-lint-'));
  try {
    fs.writeFileSync(path.join(dir, 'server.ts'), `import { router } from './routes';
app.get('/api/v1/models', handler);
app.post('/api/v1/legacy', handler);
app.get('/api/provider/v1/models', handler);
app.use('/api/v1/items', router);`);
    fs.writeFileSync(path.join(dir, 'routes.ts'), `export const router = Router();
router.get('/old', handler);
router.post('/old', handler);
router.get('/new', handler);`);
    const routes = collectRoutes(path.join(dir, 'server.ts'));
    assert.deepEqual(violations(routes), [
      'GET /api/v1/items/new', 'GET /api/v1/items/old', 'POST /api/v1/items/old', 'POST /api/v1/legacy',
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checks imported API path constants', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-map-'));
  try {
    fs.mkdirSync(path.join(dir, 'api'));
    fs.writeFileSync(path.join(dir, 'api', 'chat.ts'), "export const chatApi = { route: '/api/v1/new' } as const;");
    fs.writeFileSync(path.join(dir, 'server.ts'), "import { chatApi } from './api/chat'; app.post(chatApi.route, handler);");
    assert.deepEqual(violations(collectRoutes(path.join(dir, 'server.ts')), []), ['POST /api/v1/new']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checks endpoints mounted with nested paths, not the mount itself', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-nested-'));
  try {
    fs.writeFileSync(path.join(dir, 'paths.ts'), "export const paths = { usage: { base: '/api/v1/usage', old: '/old', added: '/new' } } as const;");
    fs.writeFileSync(path.join(dir, 'server.ts'), "import { paths as p } from './paths'; import router from './routes'; app.use(p.usage.base, router);");
    fs.writeFileSync(path.join(dir, 'routes.ts'), "import { paths } from './paths'; const router = Router(); router.get(paths.usage.old, handler); router.post(paths.usage.added, handler); export default router;");
    const routes = collectRoutes(path.join(dir, 'server.ts'));
    assert.deepEqual(routes, ['GET /api/v1/usage/old', 'POST /api/v1/usage/new']);
    assert.deepEqual(violations(routes), ['GET /api/v1/usage/old', 'POST /api/v1/usage/new']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('allows the models exception and rejects another new v1 route', () => {
  assert.deepEqual(violations(['GET /api/v1/models', 'POST /api/v1/other'], []), ['POST /api/v1/other']);
});

test('permits only LLM and Codex search v1 contracts for both base URLs', () => {
  const permitted = ['GET /models', 'POST /messages', 'POST /chat/completions', 'POST /responses', 'POST /alpha/search'];
  for (const prefix of ['/api/v1', '/api/:provider/v1']) {
    assert.deepEqual(violations(permitted.map(route => route.replace(' /', ` ${prefix}/`))), []);
    assert.deepEqual(violations([`GET ${prefix}/usage`, `POST ${prefix}/other`, `DELETE ${prefix}/models`]), [`GET ${prefix}/usage`, `POST ${prefix}/other`, `DELETE ${prefix}/models`]);
  }
  assert.equal(declarations("export const paths = { wrong: '/api/v1/usage' } as const;", 'paths.ts').errors.length, 1);
});

test('resolves composed v1 paths and rejects disallowed declarations and methods', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composed-paths-'));
  try {
    const text = "const base = '/api/v1'; export const paths = { models: `${base}/models`, wrong: `${base}/usage` } as const;";
    fs.writeFileSync(path.join(dir, 'paths.ts'), text);
    fs.writeFileSync(path.join(dir, 'server.ts'), "import { paths } from './paths'; app.post(paths.models, handler); app.get(paths.wrong, handler);");
    assert.equal(declarations(text, 'paths.ts').errors.length, 1);
    assert.deepEqual(violations(collectRoutes(path.join(dir, 'server.ts'))), ['GET /api/v1/usage', 'POST /api/v1/models']);
    assert.equal(declarations("export const paths = { bad: `${unknown}/x` } as const;", 'paths.ts').errors.length > 0, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('requires full Fleet paths and prevents prefixed Fleet router mounts', () => {
  const base = "const base = '/api/fleet'; export const paths = { fleet: { devices: `${base}/devices`, revoke: '/api/fleet/revoke' } } as const;";
  assert.deepEqual(declarations(base, 'paths.ts').errors, []);
  assert.match(declarations("export const paths = { fleet: { devices: '/devices' } };", 'paths.ts').errors.join(' '), /full path under/);
  const file = path.resolve(__dirname, '../server/src/server.ts'), definitions = path.resolve(__dirname, '../server/src/paths.ts');
  const paths = new Set(['fleet.devices']);
  const code = `import { paths, pathBase as base } from './paths';
    import { fleetDeviceRouter as devices } from './fleetDevices';
    import { workspaceRouter } from './workspaceRoutes';
    const app = express();
    app.use(devices); app.use(workspaceRouter);
    app.use(base.FLEET_BASE, devices);
    app.use(base.FLEET_BASE, workspaceRouter);
    app.get(base.FLEET_BASE + paths.fleet.devices, handler);`;
  const errors = routeCalls(code, file, paths, definitions);
  assert.equal(errors.length, 5);
  assert.equal(errors.filter(error => error.includes('routers must be mounted at root')).length, 2);
  assert.equal(errors.filter(error => error.includes('USE base.FLEET_BASE')).length, 2);
  assert.match(errors.join(' '), /GET base/);
});


test('checks full namespaces and rejects prefixed mounts for any exported router', () => {
  const invalid = "export const paths = { history: { chat: '/chat' }, usage: { daily: '/daily' } };";
  assert.equal(declarations(invalid, 'paths.ts').errors.length, 2);
  const file = path.resolve(__dirname, '../server/src/server.ts');
  const definitions = path.resolve(__dirname, '../server/src/paths.ts');
  const paths = new Set();
  const code = `import { pathBase } from './paths';
    import { historyRouter as history } from './historyRoutes';
    import usage from './usage'; const app = express();
    app.use(history); app.use(usage);
    app.use(pathBase.HISTORY_BASE, history); app.use(pathBase.USAGE_BASE, usage);`;
  assert.equal(routeCalls(code, file, paths, definitions).filter(error => error.includes('routers must be mounted at root')).length, 2);
});

test('checks v1 routes inside a root-mounted router', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'root-router-'));
  try {
    fs.writeFileSync(path.join(dir, 'server.ts'), "import router from './routes'; app.use(router);");
    fs.writeFileSync(path.join(dir, 'routes.ts'), "const router = Router(); router.post('/api/v1/other', handler); export default router;");
    assert.deepEqual(violations(collectRoutes(path.join(dir, 'server.ts'))), ['POST /api/v1/other']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('checks hierarchical admin and API route namespaces', () => {
  const valid = "export const paths = { admin: { api: { keys: '/admin/api/keys' } }, api: { v1: { models: '/api/v1/models' } }, app: { index: '/app', wildcard: '/app/*splat' } };";
  assert.deepEqual(declarations(valid, 'paths.ts').errors, []);
  const invalid = "export const paths = { admin: { api: { keys: '/keys' } }, api: { v1: { models: '/models' } } };";
  assert.equal(declarations(invalid, 'paths.ts').errors.length, 2);
});


test('resolves pathBase members in complete path declarations', () => {
  const source = "export const pathBase = { FLEET_BASE: '/api/fleet' } as const; export const paths = { fleet: { _index: pathBase.FLEET_BASE, device: `${pathBase.FLEET_BASE}/device` } } as const;";
  assert.deepEqual(declarations(source, 'paths.ts').errors, []);
});

test('sorts nested path declarations while preserving their values', () => {
  const { sortPaths } = require('./fix-route-paths.cjs');
  const input = "export const paths = { fleet: { z: '/z', _index: '/fleet', a: '/a' }, agent: '/agent' } as const;";
  const output = "export const paths = { agent: '/agent', fleet: { _index: '/fleet', a: '/a', z: '/z' } } as const;";
  assert.equal(sortPaths(input), output);
  assert.equal(sortPaths(output), output);
  assert.throws(() => sortPaths("export const paths = { /* important */ z: '/z' };"), /Cannot safely sort/);
});


test('sorts pathBase alongside paths', () => {
  const { sortPaths } = require('./fix-route-paths.cjs');
  const input = "export const pathBase = { Z_BASE: '/z', A_BASE: '/a' }; export const paths = { z: '/z', a: '/a' };";
  const output = "export const pathBase = { A_BASE: '/a', Z_BASE: '/z' }; export const paths = { a: '/a', z: '/z' };";
  assert.equal(sortPaths(input), output);
  assert.equal(sortPaths(output), output);
});


test('requires full catalog-first history paths', () => {
  const good = "export const paths = { api: { chat: { history: '/api/chat/history' }, image: { history: { _index: '/api/image/history', byEntryId: '/api/image/history/:id' } }, tts: { history: { _index: '/api/tts/history' } } } };";
  const bad = "export const paths = { api: { chat: { history: '/api/history/chat' }, image: { history: { _index: '/history' } } } };";
  assert.deepEqual(declarations(good, 'paths.ts').errors, []);
  assert.equal(declarations(bad, 'paths.ts').errors.length, 2);
});

test('expands static path factories and rejects dynamic or incomplete paths', () => {
  const make = (base, suffix = '/models') => `
    const pathBase = { apiV1: '/api/v1', apiV1Provider: '/api/:provider/v1' };
    const llmPaths = (base: string) => ({ models: \`\${base}${suffix}\` } as const);
    export const paths = { api: { byProvider: llmPaths(pathBase.apiV1Provider), v1: llmPaths(${base}) } } as const;`;
  const good = declarations(make('pathBase.apiV1'), 'paths.ts');
  assert.deepEqual(good.errors, []);
  assert.deepEqual([...good.paths], ['api.byProvider.models', 'api.v1.models']);
  assert.ok(declarations(make('unknown'), 'paths.ts').errors.length);
  assert.ok(declarations(make("'v1'"), 'paths.ts').errors.length);
  assert.ok(declarations(make('pathBase.apiV1', '/forbidden'), 'paths.ts').errors.length);
});

test('collects expanded factory paths for v1 method checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-factory-'));
  try {
    fs.writeFileSync(path.join(dir, 'paths.ts'), `
      const pathBase = { apiV1: '/api/v1' };
      const llmPaths = (base: string) => ({ models: \`\${base}/models\` } as const);
      export const paths = { api: { v1: llmPaths(pathBase.apiV1) } } as const;`);
    fs.writeFileSync(path.join(dir, 'server.ts'), "import { paths } from './paths'; app.post(paths.api.v1.models, handler);");
    assert.deepEqual(violations(collectRoutes(path.join(dir, 'server.ts'))), ['POST /api/v1/models']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
