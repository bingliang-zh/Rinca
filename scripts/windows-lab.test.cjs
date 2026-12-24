const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const suite = readFileSync('tests/platform/fleet-device-windows.test.sh', 'utf8');

test('hosted lab avoids the interactive root prompt and cleans up only its CA', () => {
  assert.match(suite, /RUNNER_ENVIRONMENT:-.*github-hosted.*LocalMachine/);
  assert.match(suite, /Import-Certificate .*CertStoreLocation .*\$ca_store/);
  assert.match(suite, /Remove-Item -LiteralPath .*\$ca_store.*\$ca_thumbprint/);
});

test('Windows lab preserves native command arguments and parses the Hub readiness probe', () => {
  const probe = suite.match(/hub_node_ready\(\) \{[\s\S]*?python3 -c '([^']+)'/)[1];
  for (const [tags, ready] of [[['tag:hub'], true], [[], false]]) {
    const run = spawnSync('python3', ['-c', probe], {
      input: JSON.stringify([{ tags, ip_addresses: ['100.64.0.1'] }]), encoding: 'utf8',
    });
    assert.equal(run.status, ready ? 0 : 1, run.stderr);
  }
  assert.match(suite, /MSYS2_ARG_CONV_EXCL='\/CN=' (?:command )?openssl/);
  assert.match(suite, /MSYS2_ARG_CONV_EXCL='\*' command docker/);
});
