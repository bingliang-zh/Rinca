import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let dir = '';
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'auth-listeners-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  new DatabaseSync(join(dir, 'hub.db')).close();
  (await import('fs')).writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  await import('../src/db');
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR; rmSync(dir, { recursive: true, force: true });
});
it('keeps current listeners when a stale connection unsubscribes', async () => {
  const { createKey, updateKey, onApiKeyChange } = await import('../src/auth');
  const { id } = createKey('listeners');
  const counts = { old: 0, current: 0 };
  const stale = onApiKeyChange(id, () => counts.old++);
  stale();
  const current = onApiKeyChange(id, () => counts.current++);
  // Repeat the stale callback after the replacement has created a new set.
  stale();
  updateKey(id, { enabled: false });
  expect(counts).toEqual({ old: 0, current: 1 });
});
