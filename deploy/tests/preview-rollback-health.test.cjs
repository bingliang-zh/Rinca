const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
test('rollback accepts the exact health version and rejects mismatches', () => {
  const script = readFileSync(join(__dirname, '../scripts/deploy-preview.sh'), 'utf8');
  const payload = script.split('<<ROLLB\n')[1].split('\nROLLB')[0];
  // Expand the escapes removed by the deployment heredoc, not shell quotes.
  const check = payload.split('\n').find(line => line.includes('/health version mismatch:')).replace(/\\([$`\\])/g, '$1');
  const run = version => spawnSync('bash', ['-c', check], { env: { ...process.env,
    EXPECTED_VERSION: '0.11.3-preview.20261109.9801c6a6', HEALTH: JSON.stringify({ ok: true, version }) } });
  assert.equal(run('0.11.3-preview.20261109.9801c6a6').status, 0);
  assert.notEqual(run('0x11x3-previewx20261109x9801c6a6').status, 0);
});
