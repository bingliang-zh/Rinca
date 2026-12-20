import { createHash } from 'node:crypto';
import { getDb } from './db';
import { getFleetLayout, putFleetLayout } from './fleetWorkspaces';

type Cell = { present: boolean; value?: unknown };
type Change = { path: string[]; before: Cell; after: Cell };
type Transaction = { clientId: string; sequence: number; changes: Change[] };
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const problem = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cell = (value: unknown): value is Cell => !!value && typeof value === 'object'
  && typeof (value as Cell).present === 'boolean'
  && (!(value as Cell).present || Object.hasOwn(value, 'value'));

function validate(value: unknown): Transaction {
  const tx = value as Transaction;
  if (!tx || typeof tx !== 'object' || typeof tx.clientId !== 'string' || !/^[\w-]{1,100}$/.test(tx.clientId)
    || !Number.isSafeInteger(tx.sequence) || tx.sequence < 1 || !Array.isArray(tx.changes)
    || tx.changes.length < 1 || tx.changes.length > 4096) throw problem('Invalid transaction', 400);
  for (const change of tx.changes) {
    if (!change || !Array.isArray(change.path) || change.path.length > 128
      || change.path.some(key => typeof key !== 'string' || !key || forbidden.has(key))
      || !cell(change.before) || !cell(change.after)) throw problem('Invalid transaction change', 400);
  }
  return tx;
}

function apply(document: unknown, changes: Change[]): unknown {
  let root = structuredClone(document);
  for (const { path, before, after } of changes) {
    let parent: Record<string, unknown> | undefined;
    let current = root;
    for (const key of path) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) throw problem('Layout transaction conflict', 409);
      parent = current as Record<string, unknown>;
      current = Object.hasOwn(parent, key) ? parent[key] : undefined;
    }
    const key = path.at(-1);
    const present = key === undefined ? true : Object.hasOwn(parent!, key);
    const matches = (expected: Cell) => present === expected.present && (!present || equal(current, expected.value));
    if (!matches(before)) {
      if (matches(after)) continue;
      throw problem('Layout transaction conflict', 409);
    }
    if (key === undefined) {
      if (!after.present) throw problem('Invalid document', 400);
      root = structuredClone(after.value);
    } else if (after.present) parent![key] = structuredClone(after.value);
    else delete parent![key];
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw problem('Invalid document', 400);
  return root;
}

/** Commit document and retry marker in the same SQLite transaction. */
export function commitWorkspaceTransaction(owner: string, input: unknown, workspaceId: string): { document: unknown; committed: boolean } {
  const tx = validate(input), db = getDb();
  const hash = createHash('sha256').update(JSON.stringify(tx)).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT sequence, payload_hash FROM fleet_workspace_clients WHERE api_key_id = ? AND workspace_id = ? AND client_id = ?')
      .get(owner, workspaceId, tx.clientId) as { sequence: number; payload_hash: string } | undefined;
    const previous = row?.sequence ?? 0;
    if (tx.sequence <= previous) {
      if (tx.sequence !== previous || (row?.payload_hash && row.payload_hash !== hash)) throw problem('Invalid transaction replay', 409);
      const document = getFleetLayout(owner, workspaceId);
      db.exec('COMMIT');
      return { document, committed: false };
    }
    if (tx.sequence !== previous + 1) throw problem('Invalid transaction sequence', 409);
    const document = apply(getFleetLayout(owner, workspaceId), tx.changes);
    putFleetLayout(owner, workspaceId, document);
    db.prepare(`INSERT INTO fleet_workspace_clients (api_key_id, workspace_id, client_id, sequence, payload_hash) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(api_key_id, workspace_id, client_id) DO UPDATE SET sequence = excluded.sequence, payload_hash = excluded.payload_hash`).run(owner, workspaceId, tx.clientId, tx.sequence, hash);
    db.exec('COMMIT');
    return { document, committed: true };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
