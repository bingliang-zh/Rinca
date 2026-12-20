import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStoryFixture } from './storybookFixtures.js';

const call = async (fixture, path, method = 'GET', body, runtime) => {
  const response = await fixture.fetch(path, { method, headers: runtime ? { 'X-Runtime-Id': runtime } : {},
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
test('seeds real views and rejects unsupported requests without forwarding', async () => {
  const fixture = createStoryFixture({ view: 'chat', sessionCount: 3, deviceCount: 2 });
  try {
    const shell = await call(fixture, '/api/fleet/workspaces/story-preview/pane-tree');
    assert.equal(shell.body.root.view, 'rich');
    const order = '/api/fleet/devices-order';
    assert.equal((await call(fixture, order)).body, null);
    await call(fixture, order, 'PUT', { ids: ['second', 'first'] });
    assert.deepEqual((await call(fixture, order)).body, { ids: ['second', 'first'] });
    assert.deepEqual((await call(fixture, '/api/fleet/workspaces/story-preview/pane-tree')).body, shell.body);
    const list = await call(fixture, '/__mock/gateway/sessions', 'GET', undefined, 'managed');
    assert.equal(list.body.sessions.length, 3);
    assert.equal((await call(fixture, `/__mock/gateway/sessions/${shell.body.root.session}`, 'GET', undefined, 'managed')).body.messages.length, 2);
    assert.deepEqual((await call(fixture, '/api/v1/models')).body, { object: 'list', data: [] });
    assert.deepEqual((await call(fixture, '/api/extra')).body, {});
    assert.equal((await call(fixture, 'https://example.com/__mock/gateway/sessions')).status, 404);
    assert.equal((await call(fixture, '/api/unimplemented', 'POST')).status, 404);
    const stream = await fixture.fetch(`/__mock/gateway/sessions/${shell.body.root.session}/events`, { headers: { 'X-Runtime-Id': 'managed' } });
    const reader = stream.body.getReader();
    fixture.dispose();
    assert.equal((await reader.read()).done, true);
  } finally { fixture.dispose(); }
});
test('device flow creates scoped sessions and preserves confirmed fixture mutations', async () => {
  const fixture = createStoryFixture({ flow: true, sessionCount: 0, deviceCount: 3 });
  try {
    const devices = (await call(fixture, '/__mock/gateway/devices')).body.devices;
    assert.equal((await call(fixture, '/__mock/gateway/sessions', 'POST', {}, devices[2].id)).status, 503);
    const created = await call(fixture, '/__mock/gateway/sessions', 'POST', {}, devices[0].id);
    assert.equal(created.status, 200);
    assert.equal((await call(fixture, '/__mock/gateway/sessions')).body.sessions.length, 0);
    assert.equal((await call(fixture, '/__mock/gateway/sessions', 'GET', undefined, devices[0].id)).body.sessions.length, 1);
    const path = `/__mock/gateway/sessions/${created.body.state.id}`;
    assert.equal((await call(fixture, path)).status, 404);
    assert.equal((await call(fixture, path, 'DELETE', undefined, devices[0].id)).status, 204);
    assert.equal((await call(fixture, path, 'GET', undefined, devices[0].id)).status, 404);
    await call(fixture, `/__mock/devices/${devices[0].id}`, 'PATCH', { name: 'Renamed device' });
    assert.equal((await call(fixture, '/__mock/devices')).body.devices[0].name, 'Renamed device');
    await call(fixture, `/__mock/devices/${devices[0].id}`, 'DELETE');
    assert.equal((await call(fixture, '/__mock/devices')).body.devices.length, 2);
  } finally { fixture.dispose(); }
});

test('seeds board sessions into their own device runtime, never the default runtime', async () => {
  const fixture = createStoryFixture({ view: 'kanban', sessionCount: 6, deviceCount: 3 });
  try {
    const devices = (await call(fixture, '/__mock/gateway/devices')).body.devices;
    const lists = await Promise.all(devices.slice(0, 2).map(d => call(fixture, '/__mock/gateway/sessions', 'GET', undefined, d.id)));
    assert.deepEqual(lists.map(list => list.body.sessions.length), [3, 3]);
    assert.equal((await call(fixture, '/__mock/gateway/sessions')).body.sessions.length, 0);
    const path = `/__mock/gateway/sessions/${lists[0].body.sessions[0].id}`;
    assert.equal((await call(fixture, path, 'GET', undefined, devices[1].id)).status, 404);
  } finally { fixture.dispose(); }
});

test('the native model command exposes a long Pi picker and accepts dismissal', async () => {
  const fixture = createStoryFixture({ view: 'chat', sessionCount: 1, modelCount: 48 });
  try {
    const id = (await call(fixture, '/api/fleet/workspaces/story-preview/pane-tree')).body.root.session;
    const path = `/__mock/gateway/sessions/${id}`, runtime = 'managed';
    await call(fixture, `${path}/send`, 'POST', { text: '/model' }, runtime);
    const { prompt } = (await call(fixture, path, 'GET', undefined, runtime)).body.pi.ui;
    assert.equal(prompt.options.length, 48);
    assert.equal((await call(fixture, `${path}/ui`, 'POST', { promptId: prompt.id, value: null }, runtime)).status, 204);
    assert.equal((await call(fixture, path, 'GET', undefined, runtime)).body.pi.ui.prompt, null);
  } finally { fixture.dispose(); }
});

test('seeded chat leaves retain their default runtime when devices exist', async () => {
  const fixture = createStoryFixture({ view: 'chat', sessionCount: 1, deviceCount: 2 });
  try {
    const leaf = (await call(fixture, '/api/fleet/workspaces/story-preview/pane-tree')).body.root;
    assert.equal(leaf.runtime, 'managed');
    assert.equal((await call(fixture, `/__mock/gateway/sessions/${leaf.session}`, 'GET', undefined, leaf.runtime)).status, 200);
  } finally { fixture.dispose(); }
});

test('the reply notification audition completes only the right chat session', async () => {
  const fixture = createStoryFixture({ replyNotification: true, deviceCount: 1, sessionCount: 0 });
  try {
    const { body: { root } } = await call(fixture, '/api/fleet/workspaces/ws-yagi/pane-tree');
    const session = async pane => (await call(fixture, `/__mock/gateway/sessions/${pane.session}`, 'GET', undefined, pane.runtime)).body;
    assert.equal(root.dir, 'h');
    assert.deepEqual([root.a.view, root.b.view], ['rich', 'rich']);
    const left = await session(root.a), right = await session(root.b);
    assert.equal(right.state.status, 'running');
    assert.equal(right.messages.length, 1);
    assert.equal((await call(fixture, '/__mock/reply-notification', 'POST')).status, 200);
    assert.deepEqual(await session(root.a), left);
    const completed = await session(root.b);
    assert.equal(completed.state.status, 'completed');
    assert.equal(completed.messages.at(-1).role, 'assistant');
    assert.equal(completed.revision, right.revision + 1);
  } finally { fixture.dispose(); }
});

test('allows local image decoding without forwarding network requests', async () => {
  const fixture = createStoryFixture();
  const url = URL.createObjectURL(new Blob(['local image']));
  try {
    assert.equal(await (await fixture.fetch('data:text/plain,local%20image')).text(), 'local image');
    assert.equal(await (await fixture.fetch(url)).text(), 'local image');
  } finally { URL.revokeObjectURL(url); fixture.dispose(); }
});

test('synthetic blank workspaces can be copied and saved', async () => {
  const fixture = createStoryFixture();
  try {
    const copy = '/api/fleet/workspaces/copy%3Ablank%3A4%3A5/pane-tree';
    assert.deepEqual((await call(fixture, '/api/fleet/workspaces/blank%3A4/pane-tree')).body, { root: null });
    assert.equal((await call(fixture, copy)).status, 200);
    const saved = { root: { type: 'pane', id: 'pane', view: 'devices' } };
    const tx = { clientId: 'test', sequence: 1, changes: [{ path: [], before: { present: true, value: { root: null } }, after: { present: true, value: saved } }] };
    assert.equal((await call(fixture, copy + '/transactions', 'POST', tx)).body.committed, true);
    assert.equal((await call(fixture, copy + '/transactions', 'POST', tx)).body.committed, false);
    assert.equal((await call(fixture, copy, 'PUT', saved)).status, 404);
    assert.equal((await call(fixture, '/api/fleet/shell')).status, 404);
    assert.equal((await call(fixture, '/api/fleet/workspaces/blank%3A4/pane-tree/transactions', 'POST', tx)).body.committed, true);
    assert.deepEqual((await call(fixture, copy)).body, saved);
  } finally { fixture.dispose(); }
});
