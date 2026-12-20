const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createComponentBridge } = require('../pi-ui-component');

test('submits auth text without exposing it in the next browser snapshot', async () => {
  let received;
  const login = new class LoginDialogComponent {
    inputResolver(value) { received = value; }
    render() { return ['Authenticate']; }
    handleInput() { assert.fail('Auth text must not use the terminal editor'); }
  }();
  const bridge = createComponentBridge({ ui: { getFocusedComponent: () => login } });
  const prompt = bridge.snapshot();
  assert.equal(prompt.secret, true);
  assert.equal(await bridge.respond(prompt.id, 'text:test-value'), true);
  assert.equal(received, 'test-value');
  assert.equal(bridge.snapshot().secret, false);
  assert.doesNotMatch(JSON.stringify(bridge.snapshot()), /test-value/);
});
