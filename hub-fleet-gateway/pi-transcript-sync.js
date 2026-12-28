'use strict';
const { stat, readFile } = require('node:fs/promises');

async function revision(file) {
  const { dev, ino, size, mtimeMs, ctimeMs } = await stat(file);
  return `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
}

// Polling and RPCs share one resume. Pi owns both parsing and selection of
// the active branch, exactly as when opening the file in a fresh terminal.
function createTranscriptSync(runtime, pi, cwd) {
  let checkedSession, checkedRevision, pending;

  async function check() {
    const session = runtime.session;
    const file = session.sessionFile;
    const busy = () => session.isIdle === false || session.isStreaming || session.isRetrying || session.isCompacting || session.isBashRunning;
    if (!file || busy()) return;
    let current;
    try {
      current = await revision(file);
    } catch (error) {
      // Pi assigns a path before a new session's first persisted entry.
      if (error.code === 'ENOENT' && checkedSession !== session && !session.messages.length) return;
      throw error;
    }
    if (checkedSession === session && current === checkedRevision) return;
    const text = await readFile(file, 'utf8');
    if (!text.endsWith('\n') || current !== await revision(file)) throw Error('Transcript not ready');
    const [header, ...entries] = pi.parseSessionEntries(text);
    if (header?.type !== 'session' || header.id !== session.sessionId || header.version !== pi.CURRENT_SESSION_VERSION) {
      throw Error('Unexpected Pi transcript');
    }
    if (runtime.session !== session || session.sessionFile !== file) throw Error('Pi session changed');
    if (busy()) return;
    // Local turns (including unsaved /tree navigation) need no resume.
    const manager = session.sessionManager;
    const external = entries.filter(entry => !manager.getEntry(entry.id));
    if (external.length && external.every(entry => entry.type === 'session_info')) {
      // Reload Pi's title index without firing session_start(resume). Only let
      // the leaf advance when the new titles extend the current selection.
      const leaf = manager.getLeafId();
      let tip = leaf;
      for (const entry of external) {
        if (entry.parentId === tip) tip = entry.id;
      }
      manager.setSessionFile(file);
      if (manager.getLeafId() !== tip) {
        if (tip === null) manager.resetLeaf();
        else manager.branch(tip);
      }
    } else if (external.length) {
      const result = await runtime.switchSession(file, { cwdOverride: cwd });
      if (result.cancelled) throw Error('Pi cancelled resume');
    }
    checkedSession = runtime.session;
    checkedRevision = current;
  }

  return function syncTranscript() {
    pending ??= check().finally(() => { pending = undefined; });
    return pending;
  };
}

module.exports = { createTranscriptSync };
