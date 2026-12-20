# Incident-derived live Agent E2E checks

These are real requests to an already deployed non-production Hub, using its
real self-host models, Pi runtime, search and owner workspace. No fake model,
mock service or unit-test harness is involved. The shared suite in
`server/src/agentE2e.js` is used by both this CLI and **Admin Self-host Full**.
Quick keeps its previous behavior and defaults.

```text
public HTTPS -> authenticated Hub -> isolated owner runtime -> self-host model
                                      |                     |
                                real files/artifacts    native tool loop
                                      |
                            download / private website
```

## Scope and safety

- Node 22.19+ (24 recommended), a reachable Preview/Matrix origin,
  and two **dedicated test owners** whose workspaces are already provisioned.
- Supply credentials in an owner-private JSON file, never CLI arguments:
  `{"primary":{"key":"..."},"secondary":{"key":"..."}}`.
- The primary owner must authorize self-host models. Tests select only models
  advertised by the live catalog, and never fall back to hosted inference.
- Synthetic sessions/files have a unique run prefix. The runner deletes only
  the sessions it creates, including on failure. It never restarts services,
  changes a customer's settings, or deletes another owner's files.
  Manual compaction temporarily reduces only the disposable owner's retained
  tail to 256 tokens, then restores its complete settings in `finally`.
  Workspace files and uploaded attachments persist under the product's normal
  retention policy; use disposable owners, not a customer's workspace.
- Run serially: these are bounded functional checks, not a GPU load test.
  Network/model/search failures fail the relevant case; do not turn failures
  into passes by substituting a hosted model or accepting empty output.
- Reports contain case IDs, selected model IDs, timing and synthetic session/
  request IDs, never credentials, capability URLs or raw model/tool responses.
  Assertion errors use fixed descriptions rather than serializing responses.

## Run

```bash
pnpm --filter @hub/server build
node deploy/e2e/self-host-agent.mjs \
  --base-url https://your-preview.example \
  --credentials-file /private/path/e2e-owners.json \
  --report /private/path/e2e-results.jsonl
```

The equivalent package script is `pnpm test:e2e:agent` with the same arguments.
It is intentionally not part of `pnpm test`, builds or automatic deployment.
Admin runs it only when Self-host coverage is `full`.

`--keep-sessions` preserves synthetic sessions for a subsequent browser check.
Delete them afterward using the IDs in the private run-state file next to the
report. The default is cleanup. A per-operation deadline prevents a missing
terminal event or stuck task from hanging preflight indefinitely.

## Cases and evidence required

| Case | Required live evidence |
| --- | --- |
| Catalog and readiness | Both owner runtimes ready; self-host catalog and native Harness selection agree; no capability/token leaks in public model rows. |
| Native transport | Each advertised self-host Chat/Responses stream terminates normally and returns a run-unique answer, including with gzip accepted by the client and browser Origin/Referer/Fetch metadata on the public request. |
| Public search Agent | `/api/agent/chat`, not the private bridge: real search lifecycle, subsequent model continuation, normal terminal event and request/session correlation. |
| File task | Every self-host Harness model consumes a CSV attachment, executes real tools, writes and explicitly publishes a correct JSON report; downloaded bytes match the synthetic expected result. |
| Vision | Each self-host model advertising images counts a synthetic PNG, then completes an image-only follow-up with retained task context. |
| Replay and failed tools | A deliberately missing synthetic file produces a persisted tool error; subsequent successful work and repeated session GET retain the full transcript. |
| Model switching | Switch between two advertised self-host models in the same session after tool use; recover a unique marker without re-supplying it. Report unavailable second-model coverage as skipped, not passed. |
| Compaction | Queue manual native compaction, wait for completion, then verify continuation using the earlier task and its workspace report. No global settings change or 256k fill. |
| Website delivery | Native publication, valid ZIP with all relative HTML/CSS/JS/JSON bytes through the existing owner-authenticated download, and changed revision/ZIP bytes after an edit. |
| Owner isolation and revocation | Another owner's key cannot read the session, attachment or artifact. Anonymous download and path escape are denied; deleting the synthetic session revokes artifact metadata and download access. |
| Stop and reuse | Stop a bounded running task, verify terminal/cleared queue, then successfully execute a new task in the same session. |
| Persistent goals (each self-host model) | Original file-based completion, four productive turns before a report, intentionally fabricated proof rejected then corrected, and unchanged reads across continuations correctly blocked as `no_progress`. Verify real file bytes and canonical native evidence, not model-authored claims. |

Browser checks additionally verify session reopen, visible result actions and
actual relative JavaScript execution inside the opaque-origin preview iframe.
Open `/app/agent/preview/:artifactId` using the existing App login. Verify module
imports, local JSON `fetch`, CSS/images, interaction, manual refresh and automatic
revision updates. Unchanged metadata must preserve interaction state without
redownloading. Confirm the iframe has `srcdoc` and `sandbox="allow-scripts"`, no
API Key or preview token in its document/URLs, and cannot read parent DOM/storage.
Only metadata and ordinary authenticated ZIP downloads should appear on the
network: no preview-access/renewal or anonymous asset requests. Revoking the test
key or deleting its synthetic session must clear the iframe on the next poll.
The backend suite validates authenticated bundle delivery, not browser execution;
these Chrome checks are separate acceptance evidence.
API results alone do not establish these UI behaviors.

### Token-free LAN Chat browser acceptance

Key-authenticated Agent E2E checks do not cover the App's token-free LAN entry.
On Matrix, also use the real Chrome App without a stored API key:

- Agent discovery must return 200 without an `Authorization` header. Both
  advertised self-host models must allow the Web search switch to move in
  both directions and retain the selected state, including before the first
  message after browser focus and actual catalog/capability revalidation.
- With search off, send a short unique-marker prompt through each advertised
  native Chat protocol using the UI API selector. Require HTTP 200, normal
  completion and the marker in the rendered reply.
- With search on, require the real `/api/agent/chat` request, search lifecycle,
  nonempty sources and a completed rendered reply for each self-host model.
- Pricing and Usage must load without empty-Bearer requests or spurious 401s.
  Explicit empty or invalid credentials must still be rejected; valid supplied
  keys must retain their normal authorization behavior.

Observe actual browser requests, not only a checked DOM property. Delete only
the synthetic conversations created for this acceptance; never clear shared
history or browser storage. Record sanitized statuses/counts, not credentials
or raw conversation/search content.

## Admin / CLI Self-host Full

Select `full` for Self-host in Dashboard's preflight coverage dialog.
Other providers can retain their existing choices. The retired `extended`
value normalizes to `full` for stored snapshots and older clients.

```bash
pnpm live:preflight --self-host-profile full --json
```

The running Hub must contain the updated code and have healthy automatic owner
supervision. The job creates two self-host-only keys, waits up to three minutes
for their public Harness readiness, then runs serial bounded real-model cases.
It streams per-case nodes through the existing SQL-backed job/WebSocket tree.
Each case has a four-minute deadline. Goal execution is separately capped at
140 seconds and 80,000 cumulative tokens (including repeated native
instructions/tool definitions, not an 80,000-token generated answer).
Cancellation aborts active requests; separate bounded cleanup deletes synthetic
sessions and removes both temporary keys and their request rows. The supervisor
subsequently removes bindings/stops runtimes; volumes retain normal policy.
Customers' workspaces/settings are never used.

Failed-node retry creates a fresh owner pair and executes the shared suite up
to that node, including prerequisites and cleanup. Only the requested node's
retry result replaces a previous result. A case missing from the new catalog
does not pass silently. Cleanup failures are visible; after Admin cancellation,
late failures are logged without reopening the terminal SQL job.

There is no added Quick file round-trip, no hosted fallback, and no
provider/model/effort/context Cartesian product.

The incident/coverage assessment and actual execution results live under
`docs/verification/`; passing self-host checks cannot prove an Azure large-
catalog OOM fix, an official DeepSeek upstream's compression behavior, a real
256k compaction boundary, or host-crash recovery.

## Goal evidence repair without deploying Preview

`goal-evidence.mjs` runs the newly built Harness in a fresh, non-root, read-only
Docker container with disposable workspace/data tmpfs mounts. It exercises the
real native HTTP API and tool loop against Preview/Matrix's actual self-host
Responses endpoints. A bounded same-protocol host proxy keeps the Hub key out
of tool subprocesses; the container receives only a short-lived scoped local
capability. It does not update or restart a shared Hub or owner runtime.

```bash
pnpm --dir deploy/pi-agent build
docker build -f deploy/pi-agent/Dockerfile -t ai-proxy-hub-pi-agent:goal-e2e .
node deploy/e2e/goal-evidence.mjs \
  --base-url https://your-preview.example \
  --credentials-file /private/path/e2e-owners.json \
  --report /private/path/goal-results.jsonl
```

The image must contain the pinned Pi dependencies and `/app/pideploy/config`;
the runner mounts the current local build at `/app/pideploy/dist`. The default
image is the locally built `ai-proxy-hub-pi-agent:goal-e2e`; `--image` may select
another compatible image.
The credentials format is the same as above, but only `primary` is needed.
Provision a disposable self-host-only key, and revoke it/remove its diagnostic
usage afterward. The runner removes only its own container and temporary
capability file; it never deletes the caller's Hub key.
The adjacent `.stderr.log` is owner-private SDK diagnostic data, not a sanitized
receipt; do not commit or publish it.

For each discovered self-host Responses model, the cases repeat the original
failed goal, require four separate productive tool turns before reporting, and
deliberately submit an invalid proof before recovering to verified completion.
An additional repeated-read case must still reach `blocked/no_progress` across
native continuation boundaries, without being mistaken for successful progress.
Every pass requires correct real file bytes and accepted evidence bound to an
actual successful persisted tool result. This establishes the isolated native
repair, **not deployment or public-gateway/browser acceptance of that repair**.

The shared Agent E2E negative-evidence case first creates and reads its real
fixture, then requests an explicitly invalid source ID against that genuine
observation. The model must execute the invalid report, receive a native
validation error, and only afterward submit accepted canonical evidence.
This avoids asking a model to invent an observation before any source exists.
Skipping the invalid call, rejecting an unrelated report, or accepting the
invalid ID remains a failure; there is no hidden retry or relaxed assertion.
