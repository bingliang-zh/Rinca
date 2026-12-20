import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SqliteSessionStore } from '../src/sessionStore';

function freshDb(): DatabaseSync {
  return new DatabaseSync(':memory:');
}

describe('SqliteSessionStore', () => {
  let db: DatabaseSync;
  let store: SqliteSessionStore;

  beforeEach(() => {
    db = freshDb();
    store = new SqliteSessionStore(db);
  });

  it('set then get returns the session', async () => {
    await new Promise<void>((resolve, reject) => {
      store.set('sid1', { cookie: { maxAge: 60000 }, admin: true } as any, (err) => err ? reject(err) : resolve());
    });
    const sess = await new Promise<any>((resolve, reject) => {
      store.get('sid1', (err, s) => err ? reject(err) : resolve(s));
    });
    expect(sess.admin).toBe(true);
  });

  it('get on unknown sid yields null', async () => {
    const sess = await new Promise<any>((resolve, reject) => {
      store.get('missing', (err, s) => err ? reject(err) : resolve(s));
    });
    expect(sess).toBeNull();
  });

  it('destroy removes the session', async () => {
    await new Promise<void>((r) => store.set('sid2', { cookie: { maxAge: 60000 } } as any, () => r()));
    await new Promise<void>((r) => store.destroy('sid2', () => r()));
    const sess = await new Promise<any>((r) => store.get('sid2', (_e, s) => r(s)));
    expect(sess).toBeNull();
  });

  it('expired sessions are not returned and get pruned', async () => {
    db.prepare('INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?)').run('old', Date.now() - 1000, '{}');
    const sess = await new Promise<any>((r) => store.get('old', (_e, s) => r(s)));
    expect(sess).toBeNull();
    const row = db.prepare('SELECT sid FROM sessions WHERE sid = ?').get('old');
    expect(row).toBeUndefined();
  });

  it('touch updates the expiry', async () => {
    await new Promise<void>((r) => store.set('sid3', { cookie: { maxAge: 1000 } } as any, () => r()));
    const before = db.prepare('SELECT expires FROM sessions WHERE sid = ?').get('sid3') as any;
    await new Promise((r) => setTimeout(r, 10));
    await new Promise<void>((r) => store.touch('sid3', { cookie: { maxAge: 60000 } } as any, () => r()));
    const after = db.prepare('SELECT expires FROM sessions WHERE sid = ?').get('sid3') as any;
    expect(after.expires).toBeGreaterThan(before.expires);
  });

  it('clear removes everything', async () => {
    await new Promise<void>((r) => store.set('a', { cookie: { maxAge: 60000 } } as any, () => r()));
    await new Promise<void>((r) => store.set('b', { cookie: { maxAge: 60000 } } as any, () => r()));
    await new Promise<void>((r) => store.clear!(() => r()));
    const rows = db.prepare('SELECT COUNT(*) as n FROM sessions').get() as any;
    expect(rows.n).toBe(0);
  });
});
