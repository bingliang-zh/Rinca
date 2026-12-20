# Fleet Kanban — Device-Local Truth

Status: drafted (supersedes the Kanban status rules of spec 64).
Related: [spec 64 agent workspace views](64-agent-workspace-views.md),
[spec 62 hub gateway API protocol](62-hub-gateway-api-protocol.md).

## Problem

The shipped board composes three overlapping sources in the frontend: the
live chat snapshot's `working` flag, the gateway's `boardStatus` pass-through,
and a static fallback status, plus a ten-entry `COLUMN` table in `data.ts`.
The same session therefore lands in different columns depending on which Hub
pane happens to watch it, and the frontend needs `statusFor` plus a mapping
table to produce a three-column answer. Every rule change touches gateway,
Pi agent and web at once.

## Principle

One truth, on the device. The Gateway owns it; the Hub and the browser only
display what the device reports. The browser maps a three-value enum and
draws; it never judges.

## Status model

Each session resolves to exactly one column key:

| Key | Meaning | Source |
| --- | --- | --- |
| `running` | A Pi process has an active turn for this session (`agent_start` seen, `agent_settled` not). Whether a Hub client is watching, or the reply is streaming to one, is irrelevant. | 60-second activity lease; never stored |
| `done` | A stored status row matches the transcript's current fingerprint. | `kanban_status` table |
| `todo` | Default: no valid row, or the row's fingerprint no longer matches the transcript. | absence |

Resolution order at read time is lease → stored row → default. Nothing else
is consulted. The stored row is written either by the device-local agent
after a model check or by a user drag; the two are indistinguishable and
neither has privilege.

## Components

### Hub Gateway — the only truth, zero LLM

- Owns `<gateway-state>/kanban.db` under `~/.hub-fleet-gateway/` by default
  (SQLite, device-local). Local agents and the gateway must use the same path.
- On `sessions.list`, merges the live lease, the stored rows and the default
  into `status: running | todo | done` and returns stored `position` values.
- Serves drag writes; validates them; performs no model calls, no retries,
  no knowledge of providers.
- Invalidates implicitly: a stored row whose fingerprint (transcript
  `mtimeMs` + `size`) no longer matches is treated as absent at read time.
  The gateway never re-checks or deletes; writers reconcile.

### activity.js Pi extension — the `running` signal

Unchanged in role: writes a per-session lease file (60 s expiry, refreshed
every 15 s) between `agent_start` and `agent_settled` so the gateway can
recognise busy sessions it did not spawn itself, including interactive
terminals. The gateway's own Pi workers report turn activity directly; both
feed one lease view.

### pi-session-kanban agent — the only model caller

- Periodically scans the session directory for transcript changes.
- Queries its configured self-host model only when the transcript fingerprint
  has no matching `kanban_status` row (a user drag already wrote one — the
  agent skips it, which is cache reuse, not privilege).
- Writes results as plain rows. Rate limits, retries, prompt and model choice
  live entirely here.

## Storage contract

```sql
-- Written by the agent and by drag operations; read by the gateway.
CREATE TABLE kanban_status (
  session_id  TEXT PRIMARY KEY,
  status      TEXT NOT NULL CHECK (status IN ('todo','done')),
  fingerprint TEXT NOT NULL,             -- transcript mtimeMs + size
  updated_at  INTEGER NOT NULL
);
-- Manual column order, meaningful for the todo/done columns only.
CREATE TABLE kanban_position (
  session_id TEXT PRIMARY KEY,
  position   INTEGER NOT NULL
);
```

There is no override table and no manual flag. A drag to Done is exactly a
verdict write with the current fingerprint; a new user message changes the
fingerprint and drops the session back to Todo, after which the agent may
re-derive `done` or not. Same rule for machine-written rows.

## Interaction rules

- **In progress is read-only**: no drag out, no drag in, no reordering.
  It mirrors lease state only; the server rejects any move whose source or
  target column is `running`.
- `todo ⇄ done` drags and per-column reordering are freely available and
  persist through the gateway.
- A card without a stored row or position enters Todo at the top, newest
  `modified` first.

## API changes

- `sessions.list` response: replace `boardStatus?: string` with
  `status: 'running' | 'todo' | 'done'` and optional `position`.
- New gateway operations (Hub forwards drags):
  - `kanban.move { session, column, before }` — `column ∈ {todo, done}`,
    writes `kanban_status` (current fingerprint) and the resulting position.
  - `kanban.order { column, ids }` — bulk reorder of a complete judgment
    column. A stale order or invalid neighbor makes no persistent changes.
- Hub server and web become transports: no status vocabulary beyond the enum.

## Retirements

- `statusFor`, the ten-state `COLUMN` map and `boardStatus` plumbing in
  `web/app/src/fleet` — Kanban renders the enum directly.
- The live-snapshot `working` fast path: watching a session no longer moves
  cards.
- `.fleet-kanban.json` as the gateway→Hub contract, and the agent's own
  snapshot writer. The lease directory remains as the agent/gateway internal.
- The agent's batch pacing rules (per-run caps) stay internal to it; the
  gateway never blocks on a model.

## Migration

1. Gateway keeps reading `.fleet-kanban.json` temporarily, importing rows
   into `kanban_status` on first run (fingerprint recomputed at import).
2. Flip `sessions.list` to the new enum; web drops the fallback logic in the
   same release, since old Hubs pair with new web and vice versa via the
   version gate already used by `boardStatus`.
3. Delete the snapshot writer from pi-session-kanban once no supported
   gateway reads the file.
