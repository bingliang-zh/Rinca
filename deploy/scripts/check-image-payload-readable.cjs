#!/usr/bin/env node
/**
 * Assert the image payload is readable by the uid the Hub runs as.
 *
 * `git checkout` under the deploy script's `umask 077` creates new files as
 * 0600, and both Docker COPY and `pnpm deploy` preserve those modes into the
 * image. The Hub runs as uid 1000 (not root), so an unreadable dependency is a
 * start-up crash: the 2026-11-04 preview deploy shipped an unreadable
 * `@hub/agent-contract` and the container crash-looped with
 * `Cannot find module '@hub/agent-contract'`.
 *
 * This runs at image build time as the runtime uid, so a mode regression fails
 * the build instead of production. Module resolution goes through
 * `createRequire` anchored at the payload root, so the check exercises the same
 * resolution the server performs rather than this script's own location.
 *
 * Usage:
 *   node check-image-payload-readable.cjs --root DIR \
 *     [--file PATH]... [--dir PATH]... [--module NAME]...
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

function fail(message) {
  console.error(`payload check failed: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
let root = process.cwd();
// The Hub runs as uid 1000 in both image flavours. The SearXNG bundle base has
// only BusyBox setpriv (no --reuid), so the check drops privileges itself rather
// than depending on a host tool the two base images do not share.
let dropToUid = 1000;
const files = [];
const dirs = [];
const modules = [];

for (let i = 0; i < args.length;) {
  const flag = args[i++];
  if (flag === '--no-drop') {
    dropToUid = -1;
    continue;
  }
  const value = args[i++];
  if (value === undefined) fail(`missing value for ${flag}`);
  if (flag === '--root') root = value;
  else if (flag === '--uid') dropToUid = Number(value);
  else if (flag === '--file') files.push(value);
  else if (flag === '--dir') dirs.push(value);
  else if (flag === '--module') modules.push(value);
  else fail(`unknown argument: ${flag}`);
}

if (!Number.isInteger(dropToUid)) fail(`invalid uid: ${dropToUid}`);

// Root passes `access` on anything, so the check is meaningless without the
// privilege drop. Doing it in-process keeps it portable across base images.
if (process.getuid() === 0 && dropToUid >= 0) {
  try {
    process.setgid(dropToUid);
    process.setuid(dropToUid);
  } catch (error) {
    fail(`cannot drop to uid ${dropToUid}: ${error.message}`);
  }
}

// Compare against the real path: /tmp and /var are symlinks on macOS, so a
// lexical prefix check would reject a module that genuinely lives in the payload.
root = fs.realpathSync(path.resolve(root));
process.chdir(root);

const readable = [];
for (const file of files) {
  try {
    fs.accessSync(path.resolve(root, file), fs.constants.R_OK);
  } catch {
    fail(`${file} is not readable by uid ${process.getuid()}`);
  }
  readable.push(file);
}

for (const dir of dirs) {
  try {
    fs.readdirSync(path.resolve(root, dir));
  } catch {
    fail(`${dir} is not listable by uid ${process.getuid()}`);
  }
  readable.push(`${dir}/`);
}

const requireFromPayload = createRequire(path.join(root, 'package.json'));
for (const name of modules) {
  let resolved;
  try {
    resolved = requireFromPayload.resolve(name);
  } catch {
    fail(`${name} does not resolve from ${root}`);
  }
  const realResolved = fs.realpathSync(resolved);
  if (!realResolved.startsWith(root + path.sep)) {
    fail(`${name} resolved outside the payload: ${realResolved}`);
  }
  try {
    requireFromPayload(name);
  } catch (error) {
    fail(`${name} cannot be loaded: ${error.message}`);
  }
  readable.push(name);
}

console.log(`payload ${root} readable as uid ${process.getuid()}: ${readable.join(', ')}`);
