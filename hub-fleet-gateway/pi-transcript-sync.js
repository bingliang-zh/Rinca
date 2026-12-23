'use strict';
const { statSync } = require('node:fs');
const { open: openFile } = require('node:fs/promises');

/* Bring an in-memory Pi session back in step with its transcript file.

   The fleet worker owns one live Pi session, but the same transcript file is
   appendable from another Pi process at any time (the classic case: a user
   ssh's into the device and continues the session in the terminal). Pi's
   SessionManager keeps its entries in memory and only appends to the file;
   it never re-reads what another writer added, so the worker rendered a
   stale view and — worse — continued the session from a stale leaf, forking
   the transcript's tree.

   The transcript is shared truth, but adopting it must never damage it:

   - Nothing here ever writes to the file. A file that is empty, half-written
     (no trailing newline), or not yet parseable is left alone and retried on
     the next revision change; a file belonging to a different session id is
     rejected. This matters because SessionManager.setSessionFile on an empty
     file would create a new session and rewrite the file.
   - Writes are checked incrementally: only the bytes appended since the last
     verified check are parsed. When every new entry is one the worker itself
     wrote, the memory session is already current and nothing is reloaded.
   - Unknown entries are adopted: the session is reloaded from the validated
     file. If the file's newest entry continues the worker's current leaf,
     the leaf advances onto the external turns; if the external writer
     branched from an older entry, the worker's own leaf is restored instead
     — a user's chosen branch is never silently overridden. The adopted
     entries stay in the session as dormant branches, exactly as entries
     reached through /tree.
   - A streaming, retrying or compacting turn is never disturbed; the
     adoption happens on the next quiet sync. A deferred file keeps its old
     baseline so the next call retries. */
const defaultIo = {
  stat: statSync,
  /* Returns the file text from byte offset `start` to EOF (null if the file
     shrank below `start`, meaning it was replaced). `start` always lands on
     a line boundary: verification only ever advances past a trailing newline,
     which is a single byte and never splits a UTF-8 sequence. */
  async readFrom(path, start) {
    const handle = await openFile(path, 'r');
    try {
      const size = (await handle.stat()).size;
      if (size < start) return null;
      const buffer = Buffer.alloc(size - start);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
        if (bytesRead <= 0) return null;
        offset += bytesRead;
      }
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  },
};

function createTranscriptSync(io = defaultIo) {
  let revision;          // last file revision (size:mtimeMs) already accounted for
  let verifiedBytes;     // byte offset below which the file is known to match memory
  let rejectedRevision;  // revision that belonged to a different session id

  const parseEntries = (text, start) => {
    // Pi writes one JSON entry per line and loadEntriesFromFile skips blank
    // and malformed lines; a missing trailing newline means a writer is still
    // mid-line, so the file is not ready to adopt yet.
    if (text.length > 0 && !text.endsWith('\n')) return null;
    const entries = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return start > 0 ? { entries, prefix: false } : { entries, prefix: true };
  };

  const isDescendantOf = (manager, entryId, ancestorId) => {
    const byId = manager.byId;
    let current = byId.get(entryId);
    const seen = new Set();
    while (current && !seen.has(current.id)) {
      if (current.id === ancestorId) return true;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return false;
  };

  return {
    /* Drop all baselines: the given session's current memory state is the
       truth (used after a rebind to a new or rewritten session file). */
    reset(session) {
      revision = undefined;
      verifiedBytes = undefined;
      rejectedRevision = undefined;
      try {
        const info = io.stat(session?.sessionFile);
        revision = `${info.size}:${info.mtimeMs}`;
        verifiedBytes = info.size;
      } catch {
        revision = '';
      }
    },
    /* Adopt externally appended transcript entries into `session` once it is
       quiet. Returns true when the session changed and views should refresh. */
    async sync(session) {
      const file = session?.sessionFile;
      if (!file || session.isStreaming || session.isRetrying || session.isCompacting) return false;
      let info;
      try {
        info = io.stat(file);
      } catch {
        return false;
      }
      const current = `${info.size}:${info.mtimeMs}`;
      if (current === revision || current === rejectedRevision) return false;
      revision = current;
      const manager = session.sessionManager;
      if (!manager) return false;

      const known = new Set(manager.fileEntries.map(entry => entry.id));

      // Fast path: only the not-yet-seen tail has to justify itself. Entries
      // the worker wrote itself are already in memory, so nothing to adopt.
      if (verifiedBytes !== undefined && info.size >= verifiedBytes) {
        const delta = await io.readFrom(file, verifiedBytes);
        if (delta !== null) {
          const parsed = parseEntries(delta, verifiedBytes);
          if (parsed && parsed.entries.every(entry => known.has(entry.id))) {
            verifiedBytes = info.size;
            return false;
          }
        }
      }

      const text = await io.readFrom(file, 0);
      if (text === null) {
        revision = undefined; // replaced while reading; retry on the next revision
        return false;
      }
      const parsed = parseEntries(text, 0);
      if (!parsed || parsed.entries.length === 0) {
        revision = undefined; // mid-write or malformed; retry later
        return false;
      }
      const entries = parsed.entries;
      const header = entries[0];
      if (header?.type !== 'session' || typeof header.id !== 'string') {
        revision = undefined;
        return false;
      }
      if (header.id !== session.sessionId) {
        rejectedRevision = current; // a different session's file: never adopt
        return false;
      }
      if (entries.every(entry => known.has(entry.id))) {
        verifiedBytes = info.size; // local writes only: memory is already current
        return false;
      }
      const leafBefore = manager.getLeafId();
      try {
        if (typeof manager._setSessionFile === 'function') manager._setSessionFile(file, entries);
        else manager.setSessionFile(file);
      } catch {
        revision = undefined; // SDK rejected the file; retry on the next revision
        return false;
      }
      verifiedBytes = info.size;
      const leafAfter = manager.getLeafId();
      if (leafBefore && manager.byId.has(leafBefore) && leafAfter !== leafBefore &&
          !isDescendantOf(manager, leafAfter, leafBefore)) {
        // The external writer continued from an older entry: keep the leaf the
        // worker (or its user) had chosen. The adopted entries stay available
        // as dormant branches, exactly as if the user had picked them in /tree.
        manager.branch(leafBefore);
        return false;
      }
      const refresh = session._refreshFinalizedContext;
      if (typeof refresh === 'function') refresh.call(session);
      else if (session.agent?.state) session.agent.state.messages = manager.buildSessionProjection().messages;
      return leafAfter !== leafBefore;
    },
  };
}

module.exports = { createTranscriptSync, defaultIo };
