'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findMisplacements, lintPackageScripts } = require('./lint-package-scripts.cjs');

test('root package.json scripts stay sorted', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(findMisplacements(pkg.scripts), [], 'run: node scripts/lint-package-scripts.cjs --fix');
});

test('sorted scripts pass, unsorted report the first expectation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-scripts-'));
  const file = path.join(dir, 'package.json');
  const write = scripts => fs.writeFileSync(file, `${JSON.stringify({ scripts }, null, 2)}\n`);
  const quiet = [];
  const log = line => quiet.push(line);

  write({ test: 'b', 'test:compile': 'a' });
  assert.equal(lintPackageScripts({ packagePath: file, log }), 0);

  write({ test: 'a', 'test:compile': 'b', lint: 'c' });
  assert.equal(lintPackageScripts({ packagePath: file, log }), 1);
  assert.match(quiet.join('\n'), /scripts\[0\] is "test", expected "lint"/);

  assert.equal(lintPackageScripts({ mode: '--fix', packagePath: file, log }), 0);
  const fixed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(fixed.scripts), ['lint', 'test', 'test:compile']);
  assert.deepEqual(fixed.scripts, { lint: 'c', test: 'a', 'test:compile': 'b' });
});
