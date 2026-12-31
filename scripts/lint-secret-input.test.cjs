const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lint } = require('./lint-secret-input.cjs');

test('rejects native inputs, MUI wrappers, templates and programmatic fields', () => {
  for (const [file, src] of [
    ['mock/settings.html', '<INPUT required TYPE=PASSWORD>'],
    ['mock/page.html', `<script>el.type = 'password'</script>`],
    ['account.tsx', '<input name="password" />'],
    ['account.tsx', '<input autoComplete="new-password" />'],
    ['server/src/admin.ts', 'const page = `<input name="password"\n type="password">`;'],
    ['Login.tsx', `<input type={'password'} />`],
    ['Login.tsx', `<InputBase type={shown ? 'text' : 'password'} />`],
    ['Login.tsx', `const kind = 'password'; const field = <TextField type={kind} />;`],
    ['Login.js', `React.createElement('input', {type: 'password'})`],
    ['Login.js', `el.setAttribute('type', 'password')`],
    ['Login.js', `el.type = 'password'`],
  ]) assert.match(lint(file, src).join(''), /SecretInput/, src);
});

test('allows only the shared implementation, not similarly named copies', () => {
  const field = `<InputBase type={shown ? 'text' : 'password'} />`;
  assert.deepEqual(lint('web/shared/src/components/SecretInput.tsx', field), []);
  assert.ok(lint('other/SecretInput.tsx', field).length);
  assert.deepEqual(lint('Page.tsx', `<SecretInput name="password" autoComplete="current-password" />`), []);
  assert.deepEqual(lint('Page.html', '<input type="text" placeholder="Password hint">'), []);
});
