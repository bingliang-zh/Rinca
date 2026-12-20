#!/usr/bin/env node
'use strict';

// Keep root package.json "scripts" in deterministic dictionary order so the
// block stays easy to scan and merge conflicts stay mechanical. Script order
// never affects behaviour (lifecycle hooks trigger by name, not position).
// Order: plain UTF-16 code-unit dictionary order (same as Python/JS <, which
// equals code point order for the ASCII names here); a prefix sorts before
// its "name:suffix" children.
const fs = require('node:fs');
const path = require('node:path');

const PACKAGE_PATH = path.join(__dirname, '..', 'package.json');

const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function findMisplacements(scripts) {
  const keys = Object.keys(scripts);
  const sorted = [...keys].sort(compareKeys);
  const misplacements = [];
  keys.forEach((key, index) => {
    if (key !== sorted[index]) misplacements.push({ key, index, expected: sorted[index] });
  });
  return misplacements;
}

function lintPackageScripts({ mode, packagePath = PACKAGE_PATH, log = console.log } = {}) {
  const raw = fs.readFileSync(packagePath, 'utf8');
  const pkg = JSON.parse(raw);
  const misplacements = findMisplacements(pkg.scripts ?? {});
  if (!misplacements.length) {
    log('[package-scripts] scripts are sorted.');
    return 0;
  }
  if (mode !== '--fix') {
    log('[package-scripts] scripts must be sorted (dictionary order):');
    for (const { key, index, expected } of misplacements) {
      log(`  scripts[${index}] is "${key}", expected "${expected}"`);
    }
    log('Fix with: node scripts/lint-package-scripts.cjs --fix');
    return 1;
  }
  const scripts = {};
  for (const key of Object.keys(pkg.scripts).sort(compareKeys)) {
    scripts[key] = pkg.scripts[key];
  }
  pkg.scripts = scripts;
  fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
  log(`[package-scripts] Sorted ${Object.keys(scripts).length} scripts.`);
  return 0;
}

if (require.main === module) process.exitCode = lintPackageScripts({ mode: process.argv[2] });
module.exports = { findMisplacements, lintPackageScripts };
