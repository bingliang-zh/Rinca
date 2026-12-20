const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

/* Device-local Kanban truth (spec 66). One status row per session, written
 * with equal rights by user drags and local device agents; the gateway only
 * reads, validates and merges the rows with the live activity lease. `running`
 * is never stored: it exists exactly while a lease is alive. */

const fingerprintOf = (stat) => `${stat.mtimeMs}:${stat.size}`;

function openKanbanStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS kanban_status (
    session_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('todo','done')),
    fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS kanban_position (
    session_id TEXT PRIMARY KEY,
    position INTEGER NOT NULL
  )`);
  return {
    isEmpty: () => db.prepare('SELECT COUNT(*) AS count FROM kanban_status').get().count === 0,
    statuses: () => db.prepare('SELECT session_id, status, fingerprint FROM kanban_status').all(),
    positions: () => new Map(db.prepare('SELECT session_id, position FROM kanban_position').all().map(row => [row.session_id, row.position])),
    setStatus: (sessionId, status, fingerprint, now = Date.now()) => db.prepare(
      'INSERT INTO kanban_status (session_id, status, fingerprint, updated_at) VALUES (?, ?, ?, ?)' +
      ' ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at',
    ).run(sessionId, status, fingerprint, now),
    // One transaction replaces the whole column: a drag either lands fully
    // or not at all, and stale rows never linger with orphan positions.
    replaceColumnPositions(sessionIds) {
      db.exec('BEGIN');
      try {
        for (const [index, id] of sessionIds.entries()) db.prepare(
          'INSERT INTO kanban_position (session_id, position) VALUES (?, ?)' +
          ' ON CONFLICT(session_id) DO UPDATE SET position = excluded.position',
        ).run(id, index);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    importRows(rows) {
      for (const row of rows) db.prepare(
        'INSERT INTO kanban_status (session_id, status, fingerprint, updated_at) VALUES (?, ?, ?, ?)' +
        ' ON CONFLICT(session_id) DO NOTHING',
      ).run(row.sessionId, row.status, row.fingerprint, row.updatedAt ?? Date.now());
    },
    close: () => db.close(),
  };
}

/* The agent's 60 s lease directory doubles as the gateway's busy signal: a
 * Pi process (interactive terminal or Hub worker alike) refreshes a marker
 * between agent_start and agent_settled. */
async function activeLeaseIds(leaseDir, now = Date.now()) {
  const ids = new Set();
  let names = [];
  try { names = await fs.promises.readdir(leaseDir); } catch { return ids; }
  for (const name of names.filter(name => name.endsWith('.json'))) {
    try {
      const marker = JSON.parse(await fs.promises.readFile(path.join(leaseDir, name), 'utf8'));
      if (typeof marker.id === 'string' && Number.isFinite(marker.expiresAt) && marker.expiresAt > now) ids.add(marker.id);
    } catch { /* A torn write just means this session is not busy. */ }
  }
  return ids;
}

/* One-time migration: the retired .fleet-kanban.json snapshot becomes ordinary
 * rows with the fingerprint recomputed at import, so imported Done rows stay
 * valid until the transcript actually changes again. */
async function importLegacySnapshot(agentDir, store, sessions) {
  let snapshot;
  try {
    snapshot = JSON.parse(await fs.promises.readFile(path.join(agentDir, 'sessions', '.fleet-kanban.json'), 'utf8'));
  } catch { return; }
  const rows = [];
  for (const session of sessions) {
    const value = snapshot?.sessions?.[session.id];
    const status = value?.status === 'completed' ? 'done' : value?.status === 'idle' ? 'todo' : undefined;
    if (!status) continue;
    try {
      rows.push({ sessionId: session.id, status, fingerprint: fingerprintOf(await fs.promises.lstat(session.path)) });
    } catch { /* Transcript vanished between listAll and import. */ }
  }
  if (rows.length) store.importRows(rows);
}

/* Resolve every listed transcript to its board column. Order of authority:
 * live lease → stored row (fingerprint still matching) → todo default. */
async function resolveKanban({ agentDir, store, sessions, leaseDir, now = Date.now() }) {
  const running = await activeLeaseIds(leaseDir ?? path.join(agentDir, '.fleet-kanban-live'), now);
  if (store.isEmpty()) await importLegacySnapshot(agentDir, store, sessions);
  const stored = new Map(store.statuses().map(row => [row.session_id, row]));
  const positions = store.positions();
  const rows = [];
  for (const session of sessions) {
    let status = 'todo';
    if (running.has(session.id)) status = 'running';
    else if (stored.has(session.id)) {
      try {
        if (stored.get(session.id).fingerprint === fingerprintOf(await fs.promises.lstat(session.path))) status = stored.get(session.id).status;
      } catch { /* Transcript deleted since listAll: fall back to the default. */ }
    }
    rows.push({ session, status, position: positions.get(session.id) });
  }
  return { rows, positions };
}

module.exports = { openKanbanStore, activeLeaseIds, importLegacySnapshot, resolveKanban, fingerprintOf };
