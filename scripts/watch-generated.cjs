#!/usr/bin/env node
// Keep generated contracts fresh while `pnpm dev` runs.
'use strict';
const { existsSync, statSync, watch } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const label = '[generated-watch]';

function run(command, args) {
  console.log(`${label} regenerating...`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) console.error(`${label} regeneration failed`);
}

function isGeneratedProtoEvent(file) {
  if (!file) return false;
  const value = String(file).replaceAll('\\', '/');
  return value === 'gen' || value.startsWith('gen/') || value.includes('/gen/');
}

function createGeneratedWatcher() {
  let timer, rerun = false, busy = false;
  const regenerate = async () => {
    busy = true;
    run(process.execPath, [path.join(root, 'shared/agent-contract/scripts/generate.mjs')]);
    run('pnpm', ['--filter', '@hub/proto', 'generate']);
    busy = false;
    if (rerun) { rerun = false; void regenerate(); }
  };
  const schedule = () => {
    if (busy) { rerun = true; return; }
    clearTimeout(timer);
    timer = setTimeout(() => void regenerate(), 100);
  };
  const watchFile = (file) => {
    if (!existsSync(file)) return;
    const dir = path.dirname(file);
    watch(dir, (_event, filename) => {
      if (!filename || path.resolve(dir, filename) === file) schedule();
    });
  };
  const watchDir = (dir, ignore) => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
    watch(dir, { recursive: true }, (_event, filename) => {
      if (!(ignore?.(filename) ?? false)) schedule();
    });
  };
  watchFile(path.join(root, 'shared/agent-contract/contract.json'));
  watchFile(path.join(root, 'shared/agent-contract/scripts/generate.mjs'));
  for (const name of ['buf.yaml', 'buf.lock', 'buf.gen.yaml', 'buf.gen.es.yaml', 'package.json']) {
    watchFile(path.join(root, 'proto', name));
  }
  watchDir(path.join(root, 'proto/hub'), isGeneratedProtoEvent);
  console.log(`${label} watching contract and proto sources`);
}

if (require.main === module) createGeneratedWatcher();
module.exports = { createGeneratedWatcher, isGeneratedProtoEvent };
