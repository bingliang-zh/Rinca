'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createTranscriptSync } = require('../hub-fleet-gateway/pi-transcript-sync.js');

// The PTY integration test covers native Pi's choice of path. Test only the
// worker's scheduling and failure handling here.
test('poll and prompt share one native resume and retry a veto', async t => {
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = `${dir}/session.jsonl`;
  const known = new Set(['local']);
  const sessionManager = {
    leaf: 'local', getEntry: id => known.has(id), getLeafId() { return this.leaf; },
    setSessionFile(file) {
      const info = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
      known.add(info.id);
      this.leaf = info.id;
      this.name = info.name;
    },
  };
  const session = { sessionFile, sessionId: 's', isIdle: true, sessionManager };
  const pi = { CURRENT_SESSION_VERSION: 3, parseSessionEntries: text => text.trim().split('\n').map(JSON.parse) };
  let attempts = 0;
  const runtime = { session, switchSession: async file => {
    assert.equal(file, sessionFile);
    return { cancelled: ++attempts === 1 };
  } };
  const sync = createTranscriptSync(runtime, pi, dir);
  fs.writeFileSync(sessionFile, '{"type":"session","version":3,"id":"s"}\n{"id":"local"}\n');
  await sync();
  fs.appendFileSync(sessionFile, '{"type":"session_info","id":"title","parentId":"local","name":"Updated"}\n');
  await sync();
  assert.equal(attempts, 0);
  assert.equal(sessionManager.name, 'Updated');
  fs.appendFileSync(sessionFile, '{"id":"external"}');
  await assert.rejects(sync(), /not ready/);
  fs.appendFileSync(sessionFile, '\n');
  session.isIdle = false;
  await sync();
  assert.equal(attempts, 0);
  session.isIdle = true;
  const poll = sync();
  assert.equal(sync(), poll);
  await assert.rejects(poll, /cancelled/);
  await sync();
  assert.equal(attempts, 2);
  fs.truncateSync(sessionFile);
  await assert.rejects(sync(), /not ready/);
  assert.equal(fs.statSync(sessionFile).size, 0);
});
