const { test } = require('node:test');
const assert = require('node:assert/strict');
const { format } = require('./format-route-paths.cjs');
test('aligns values within each group and is idempotent', () => {
  const input = "  a: {\n    x: '/x',\n    longer: '/long',\n  },\n  b: {\n    ok: '/ok',\n  },\n";
  const expected = "  a: {\n    x:      '/x',\n    longer: '/long',\n  },\n  b: {\n    ok: '/ok',\n  },\n";
  assert.equal(format(input), expected);
  assert.equal(format(expected), expected);
});


test('aligns nested path values without aligning object declarations', () => {
  const input = "  fleet: {\n    device: {\n      connect: `/device/connect`,\n      transports: `/device/transports`,\n    },\n    devices: '/devices',\n    onboard: '/onboard',\n  },\n";
  const expected = "  fleet: {\n    device: {\n      connect:    `/device/connect`,\n      transports: `/device/transports`,\n    },\n    devices: '/devices',\n    onboard: '/onboard',\n  },\n";
  assert.equal(format(input), expected);
  assert.equal(format(expected), expected);
});
