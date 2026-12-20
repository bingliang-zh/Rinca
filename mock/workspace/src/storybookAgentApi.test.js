import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStoryFixture } from './storybookFixtures.js';
import { agentApi } from './storybookAgentApi.js';

test('Storybook agent adapter reads and updates a runtime-scoped session', async () => {
  const original = globalThis.fetch, fixture = createStoryFixture({ view: 'chat', sessionCount: 1 });
  globalThis.fetch = fixture.fetch;
  try {
    const api = agentApi('story', 'managed');
    const [session] = await api.sessions();
    assert.ok(session);
    assert.equal((await api.session(session.id)).messages.length, 2);
    assert.deepEqual(await api.commands(session.id), { commands: [] });
    await api.send(session.id, 'Hello', []);
    assert.equal((await api.session(session.id)).messages.at(-1).text, 'Storybook fixture reply. No runtime was contacted.');
    assert.deepEqual(await agentApi('story', 'other').sessions(), []);
  } finally { fixture.dispose(); globalThis.fetch = original; }
});

test('Storybook terminal delivers Pi command output on its subscription', async () => {
  const original = globalThis.fetch, fixture = createStoryFixture({ view: 'tui', sessionCount: 1, modelCount: 12 });
  globalThis.fetch = fixture.fetch;
  let stop;
  try {
    const api = agentApi('story', 'managed'), [session] = await api.sessions(), output = [];
    await new Promise((resolve, reject) => {
      stop = api.watchTerminal(session.id, () => ({ cursor: 0 }), event => output.push(event.data), reject, resolve);
    });
    await api.terminalInput(session.id, '/model\r');
    assert.match(output[0], /Layout review/);
    assert.match(output.at(-1), /Choose a model/);
  } finally { stop?.(); fixture.dispose(); globalThis.fetch = original; }
});
