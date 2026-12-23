'use strict';
// Regression tests for the fleet worker's shared-transcript sync. Entries are
// written in the real Pi session format (one JSON object per line, every
// entry carrying the id/parentId tree fields); the Pi-level behaviour is
// additionally pinned by real-SDK verification.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTranscriptSync } = require('../hub-fleet-gateway/pi-transcript-sync.js');

function tempSession(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  const write = line => fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  const header = { type: 'session', id: 's1', cwd: dir };
  write(header);
  const manager = {
    fileEntries: [header], byId: new Map(), leafId: null, reloaded: 0,
    getEntryCount() { return this.fileEntries.length; },
    getLeafId() { return this.leafId; },
    branch(id) { if (!this.byId.has(id)) throw new Error(`Entry ${id} not found`); this.leafId = id; },
    append(entry) {
      entry.parentId = this.leafId;
      this.fileEntries.push(entry);
      this.byId.set(entry.id, entry);
      this.leafId = entry.id;
      write(entry);
    },
    _setSessionFile(_, entries) {
      this.reloaded++;
      this.fileEntries = entries;
      this.byId = new Map(entries.filter(e => e.type !== 'session').map(e => [e.id, e]));
      this.leafId = entries.filter(e => e.type !== 'session').at(-1)?.id ?? null;
    },
  };
  const session = {
    sessionId: 's1', sessionFile: file, sessionManager: manager,
    isStreaming: false, isRetrying: false, isCompacting: false,
    _refreshFinalizedContext() { session.refreshed = (session.refreshed ?? 0) + 1; },
  };
  return { session, manager, file, write, header };
}

// A message entry exactly as Pi writes it: tree fields included.
const entry = (id, parentId, role = 'user') =>
  ({ type: 'message', id, parentId, message: { role, content: id } });

test('adopts entries appended by another writer and advances the leaf', async t => {
  const { session, manager, write } = tempSession(t);
  manager.append(entry('a', null));
  const sync = createTranscriptSync();
  assert.equal(await sync.sync(session), false); // nothing new on disk
  write(entry('b', 'a'));
  write(entry('c', 'b', 'assistant'));
  assert.equal(await sync.sync(session), true);
  assert.equal(manager.getLeafId(), 'c');
  assert.equal(manager.getEntryCount(), 4, 'header plus the three adopted entries');
  assert.equal(session.refreshed, 1);
});

test('a local write alone never reloads the session', async t => {
  const { session, manager } = tempSession(t);
  const sync = createTranscriptSync();
  manager.append(entry('a', null));
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 0);
  assert.equal(session.refreshed, undefined);
});

test('an empty file is never adopted and never written', async t => {
  const { session, manager, file, header } = tempSession(t);
  const sync = createTranscriptSync();
  fs.truncateSync(file, 0);
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 0);
  assert.equal(fs.statSync(file).size, 0, 'the sync must not rewrite the transcript');
  assert.equal(session.sessionId, 's1');
  // the writer recovers by writing a fresh valid session file
  fs.appendFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(entry('a', null))}\n`);
  assert.equal(await sync.sync(session), true);
});

test('a half-written line defers until the writer finishes', async t => {
  const { session, manager, file } = tempSession(t);
  const sync = createTranscriptSync();
  fs.appendFileSync(file, JSON.stringify(entry('a', null))); // no trailing newline
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 0);
  fs.appendFileSync(file, '\n');
  assert.equal(await sync.sync(session), true);
});

test('a file belonging to a different session is rejected', async t => {
  const { session, manager, file } = tempSession(t);
  const sync = createTranscriptSync();
  session.sessionId = 'other';
  fs.appendFileSync(file, `${JSON.stringify(entry('a', null))}\n`);
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 0);
  assert.equal(await sync.sync(session), false, 'the rejected revision must not reparse every poll');
  session.sessionId = 's1';
  fs.appendFileSync(file, `${JSON.stringify(entry('b', 'a', 'assistant'))}\n`);
  assert.equal(await sync.sync(session), true, 'a new revision retries the adoption');
});

test('a busy turn defers the adoption until it is quiet again', async t => {
  const { session, manager, write } = tempSession(t);
  const sync = createTranscriptSync();
  session.isStreaming = true;
  write(entry('a', null));
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 0);
  session.isStreaming = false;
  assert.equal(await sync.sync(session), true);
});

test('external entries branched off an older entry keep the chosen leaf', async t => {
  const { session, manager, file } = tempSession(t);
  const sync = createTranscriptSync();
  manager.append(entry('a', null));
  manager.append(entry('b', 'a', 'assistant'));
  await sync.sync(session);
  // The worker user walks back to `a` and continues there (leaf `y`), while an
  // ssh Pi with a stale view keeps appending to the old tail `b` instead.
  manager.branch('a');
  manager.append(entry('y', 'a'));
  fs.appendFileSync(file, `${JSON.stringify(entry('x', 'b'))}\n`);
  assert.equal(await sync.sync(session), false, 'the projection does not change');
  assert.equal(manager.getLeafId(), 'y', 'the user branch wins over the file tail');
  assert.ok(manager.byId.has('x'), 'the adopted entry stays available as a dormant branch');
  // The next local turn chains onto the restored leaf, not the file tail.
  manager.append(entry('z', 'y'));
  assert.equal(manager.byId.get('z').parentId, 'y');
});

test('reset re-baselines after a rebind instead of replaying old bytes', async t => {
  const { session, manager, file } = tempSession(t);
  const sync = createTranscriptSync();
  manager.append(entry('a', null));
  await sync.sync(session);
  manager._setSessionFile(file, [entry('n', null)]); // simulated /new rebind
  fs.appendFileSync(file, `${JSON.stringify(entry('a', null))}\n`); // stale bytes from the old session
  sync.reset(session);
  assert.equal(await sync.sync(session), false);
  assert.equal(manager.reloaded, 1, 'the pre-reset bytes are never re-adopted');
});
