import { Store, SessionData } from 'express-session';
import type { DatabaseSync } from 'node:sqlite';

/**
 * express-session Store backed by node:sqlite. Sessions live in a `sessions`
 * table created on construction. Expired rows are pruned on boot and lazily
 * on each `get` miss — at our scale (single admin user) no periodic timer
 * is needed.
 */
export class SqliteSessionStore extends Store {
  constructor(private db: DatabaseSync) {
    super();
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid     TEXT PRIMARY KEY,
        expires INTEGER NOT NULL,
        data    TEXT NOT NULL
      )
    `);
    db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  }

  get = (sid: string, cb: (err: any, session?: SessionData | null) => void): void => {
    try {
      const row = this.db.prepare('SELECT expires, data FROM sessions WHERE sid = ?').get(sid) as { expires: number; data: string } | undefined;
      if (!row) return cb(null, null);
      if (row.expires < Date.now()) {
        this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
        return cb(null, null);
      }
      cb(null, JSON.parse(row.data));
    } catch (err) { cb(err); }
  };

  set = (sid: string, session: SessionData, cb?: (err?: any) => void): void => {
    try {
      const expires = expiryFromSession(session);
      const data = JSON.stringify(session);
      this.db.prepare(`
        INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET expires = excluded.expires, data = excluded.data
      `).run(sid, expires, data);
      cb?.();
    } catch (err) { cb?.(err); }
  };

  destroy = (sid: string, cb?: (err?: any) => void): void => {
    try {
      this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      cb?.();
    } catch (err) { cb?.(err); }
  };

  touch = (sid: string, session: SessionData, cb?: () => void): void => {
    try {
      const expires = expiryFromSession(session);
      this.db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?').run(expires, sid);
      cb?.();
    } catch { cb?.(); }
  };

  clear = (cb?: (err?: any) => void): void => {
    try { this.db.prepare('DELETE FROM sessions').run(); cb?.(); } catch (err) { cb?.(err); }
  };
}

function expiryFromSession(session: SessionData): number {
  const maxAge = session.cookie?.maxAge ?? 1000 * 60 * 60 * 24;
  return Date.now() + Number(maxAge);
}
