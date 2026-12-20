const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDialogBroker } = require('../pi-ui-dialogs');

test('selects locally presented options exactly once and preserves prompt order', async () => {
  const broker = createDialogBroker();
  const first = broker.open({ kind: 'select', title: 'Pick', options: ['A', 'B'] });
  const second = broker.open({ kind: 'confirm', title: 'Continue?', message: 'Confirm' });
  const initial = broker.snapshot();
  assert.deepEqual(initial.prompt.options, ['A', 'B']);
  assert.equal(broker.respond(initial.prompt.id, 'C'), false);
  assert.equal(broker.respond(initial.prompt.id, 'B'), true);
  assert.equal(broker.respond(initial.prompt.id, 'A'), false);
  assert.equal(await first, 'B');
  assert.equal(broker.respond(broker.snapshot().prompt.id, false), true);
  assert.equal(await second, false);
  assert.equal(broker.snapshot().prompt, null);
});

test('cancels outstanding prompts on abort and shutdown', async () => {
  const broker = createDialogBroker(), abort = new AbortController();
  const first = broker.open({ kind: 'input', title: 'Name' }, { signal: abort.signal });
  const second = broker.open({ kind: 'select', title: 'Pick', options: ['A'] });
  abort.abort(); assert.equal(await first, undefined);
  broker.close(); assert.equal(await second, undefined);
  assert.equal(broker.snapshot().prompt, null);
});
