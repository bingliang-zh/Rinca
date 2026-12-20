import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as esm from '../index.mjs';
import contract from '../contract.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const constantName = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

// The package entry points are generated. Their whole purpose is that three
// different consumers (a Vite bundle, a Node ESM bridge, and a CommonJS server
// test) read identical values, so a stale generated file must fail here rather
// than as a runtime disagreement between those consumers.
test('generated entries match contract.json', () => {
  for (const [key, value] of Object.entries(contract)) {
    assert.deepEqual(esm[constantName(key)], value, `${constantName(key)} is stale`);
  }
  assert.deepEqual(esm.CONTRACT, Object.freeze({ ...contract }));
  const cjs = require('../index.cjs');
  for (const [key, value] of Object.entries(contract)) {
    assert.deepEqual(cjs[constantName(key)], value, `${constantName(key)} is stale in the CJS entry`);
  }
  const declared = readFileSync(join(root, 'index.d.ts'), 'utf8');
  for (const key of Object.keys(contract)) {
    assert.match(declared, new RegExp(`declare const ${constantName(key)}: `), `${key} missing from index.d.ts`);
  }
});

test('a turn ends with exactly one terminal event', () => {
  for (const type of contract.terminalEvents) assert.equal(esm.isTerminalEvent(type), true);
  for (const type of contract.publicEvents) {
    if (!contract.terminalEvents.includes(type)) assert.equal(esm.isTerminalEvent(type), false);
  }
  assert.equal(esm.isTerminalEvent('turn.completed'), false);
});

test('only declared event names and error codes cross the boundary', () => {
  assert.equal(esm.isPublicEvent('output_text.delta'), true);
  assert.equal(esm.isPublicEvent('pi.internal_detail'), false);
  assert.equal(esm.isAgentErrorCode('agent_timeout'), true);
  assert.equal(esm.isAgentErrorCode('kaboom'), false);
});

test('the shared bounds are stated in the units the wire uses', () => {
  assert.equal(contract.requestBodyLimitBytes, 64 * 1024 * 1024);
  assert.equal(contract.maxTotalImageBytes, 30 * 1024 * 1024);
  assert.equal(contract.maxImageBytes, 10 * 1024 * 1024);
  // A retained tail can never exceed the history it was cut from.
  assert.ok(contract.maxHistoryTail < contract.maxHistoryMessages);
  assert.ok(contract.maxImageBytes <= contract.maxTotalImageBytes);
});
