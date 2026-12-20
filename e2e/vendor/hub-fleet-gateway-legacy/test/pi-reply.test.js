const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isCompletedReply } = require('../pi-reply');

const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] };
test('only a live, final assistant reply with text qualifies', () => {
  assert.equal(isCompletedReply({ type: 'agent_end', messages: [{ role: 'toolResult' }, message] }), true);
  for (const stopReason of ['toolUse', 'error', 'aborted', 'length']) {
    assert.equal(isCompletedReply({ type: 'agent_end', messages: [{ ...message, stopReason }] }), false);
  }
  assert.equal(isCompletedReply({ type: 'message_end', messages: [message] }), false);
  assert.equal(isCompletedReply({ type: 'agent_end', messages: [{ ...message, content: [{ type: 'text', text: ' ' }] }] }), false);
});
