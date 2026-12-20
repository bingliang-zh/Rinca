# Pi Web Search Agent — Development Design

Status: implementation design for `feat/pi-web-search-agent`.

This document describes the Pi web-search agent as an independently deployable
feature branch. The normative browser/API behavior remains in
[`docs/spec/22-target-web-search-adapter.md`](../spec/22-target-web-search-adapter.md),
the preflight contract remains in
[`docs/spec/42-admin-preflight.md`](../spec/42-admin-preflight.md), and the
deployment contract remains in [`deploy/SPEC.md`](../../deploy/SPEC.md).

## Purpose and boundary

The agent adds a browser-only Default chat mode backed by a private Pi SDK
bridge. It is deliberately separate from the native provider routes:

- Browser traffic enters `ai-proxy-hub` through `/api/agent/models` and
  `/api/agent/chat`.
- The Hub authenticates the API key, checks provider/model capability, resolves
  either the enabled self-host endpoint or a Hub-owned provider relay, and
  passes the resolved endpoint to the bridge in memory.
- The bridge creates one disposable in-memory `AgentSession` per turn.
- Pi may call exactly one reviewed tool, `web_search`, through the pinned
  `pi-web-access` extension.
- The policy extension pins execution to the operator-owned SearXNG provider
  with `workflow` fixed to `none`: advertised-but-unhonored arguments
  (provider, workflow, content/fetch, unknown extras) are stripped from the
  executed call instead of failing the turn, while structurally invalid calls
  (missing usable query, malformed scoping knobs, exhausted budgets) and all
  filesystem, shell, or network behavior still fail closed.
- The bridge has no host port and is reachable only on the instance's private
  Compose network. It never becomes a public provider.

The feature must not alter the wire shape or routing semantics of the native
Messages, Chat-Completions, or Responses APIs.

## Runtime architecture

The architecture (public Hub side and private bridge side) and the request
lifecycle diagram are maintained as Mermaid code blocks in this document.

### Public Hub side

```mermaid
%% public-hub-side
flowchart LR
  browser["Browser Chat UI<br/>web/app"]
  context["Browser-owned context<br/>checkpoint + retained history tail"]

  subgraph hub["Public ai-proxy-hub container"]
    auth["API-key auth + rate limit"]
    discovery["GET /api/agent/models<br/>capability discovery"]
    chat["POST /api/agent/chat<br/>validation + SSE relay"]
    resolver["Provider/model capability check<br/>resolve self-host endpoint or Hub relay"]
    catalog["Native model catalog<br/>+ provider route metadata"]
    logs[("server/data<br/>request + usage logs")]
  end

  bridge["pi-agent bridge<br/>private network only · no host port"]

  browser -->|Bearer API key| auth
  browser -->|checkpoint + tail + new input| context
  context --> chat
  auth --> discovery
  auth --> chat
  discovery --> catalog
  discovery -.->|cached readiness check| bridge
  discovery -->|eligible models + rollout flag| browser
  chat --> resolver
  resolver --> catalog
  resolver -->|internal bearer + resolved endpoint<br/>credential stays in memory| bridge
  chat --> logs
  bridge -->|relayed text/event-stream| chat
  chat --> browser
```

### Private bridge side

```mermaid
%% private-bridge-side
flowchart TD
  entry["pi-agent bridge<br/>private POST /turn"] --> coordinator["TurnCoordinator<br/>conversation lock · FIFO queue<br/>capacity · turn_id dedupe"]
  coordinator --> driver["runAgentTurn<br/>deadline + compaction + budgets"]
  driver --> runtime["Request-scoped Pi runtime<br/>provider registry in memory"]
  driver --> compactor["PiCompactor<br/>optional no-tool summary"]
  runtime --> compactor
  runtime --> session["Fresh in-memory AgentSession<br/>SessionManager.inMemory()"]
  loader["DefaultResourceLoader<br/>only pi-web-access + Hub policy"] --> session
  config["Pinned config<br/>provider=searxng · workflow=none"] --> loader

  session -->|native model calls| vllm["Resolved provider route<br/>self-host or Hub relay"]
  session -->|tool_call / tool_result hooks| policy["Hub policy extension<br/>effective allowlist: web_search"]
  policy -->|normalize + approve only safe calls| webaccess["pi-web-access<br/>tool execution"]
  webaccess -->|bounded query + retry| searxng["SearXNG<br/>bounded JSON search"]
  searxng -->|titles · snippets · safe URLs| webaccess
  webaccess -->|native tool result| session
  session -->|mapped text/search/usage events| driver
  driver -->|SSE events + one terminal event| done["SSE stream back<br/>to /api/agent/chat"]
```

### Turn flow

```mermaid
flowchart TD
  start([Open chat / submit message]) --> discover["Fetch native catalog + /api/agent/models"]
  discover --> eligible{"Bridge ready and model eligible?"}
  eligible -- "No" --> custom["Use Custom mode<br/>native provider dispatcher"]
  eligible -- "Yes; default rollout or manual selection" --> freeze["Freeze mode + reasoning<br/>preserve user images"]
  freeze --> request["Build agent request<br/>checkpoint + retained tail + text/image input"]
  request --> public["POST /api/agent/chat<br/>Bearer API key + SSE accept"]
  public --> hubcheck{"Auth, validation,<br/>capability and endpoint checks pass?"}
  hubcheck -- "No" --> publicerror["Return structured 4xx/5xx<br/>no Pi turn"]
  hubcheck -- "Yes" --> bridge["POST private /turn<br/>internal bearer + resolved endpoint"]
  bridge --> admission{"TurnCoordinator admits turn?"}
  admission -- "duplicate / in progress" --> conflict["409 conflict"]
  admission -- "capacity full" --> busy["429 agent_busy"]
  admission -- "queued" --> queue["Bounded FIFO wait<br/>abort can remove queued turn"]
  admission -- "slot granted" --> setup["Create SearchPolicySession<br/>arm soft + hard deadlines"]
  queue --> setup

  setup --> compact{"Compaction needed?"}
  compact -- "No" --> seed["Use committed checkpoint + retained history tail"]
  compact -- "Yes" --> compactstart["Emit context_compaction.started<br/>PiCompactor summarizes covered prefix"]
  compactstart --> compactok{"Summary valid and context fits?"}
  compactok -- "No" --> compactfail["response.failed<br/>agent_compaction_failed or context_too_large"]
  compactok -- "Yes" --> staged["Stage replacement checkpoint<br/>retain newest complete turns"]
  seed --> session["Create fresh in-memory Pi AgentSession<br/>load only web_search"]
  staged --> session

  session --> prompt["AgentSession.prompt()<br/>Pi owns the internal tool loop"]
  prompt --> model["Call resolved vLLM model"]
  model --> searchneeded{"Model requests web_search?"}
  searchneeded -- "No" --> text["Stream mapped output_text.delta events"]
  searchneeded -- "Yes" --> evaluate["Policy evaluates query shape,<br/>scope knobs and per-turn budgets"]
  evaluate --> approved{"Approved?"}
  approved -- "No" --> policyfail["Fail closed<br/>agent_invalid_request / agent_timeout"]
  approved -- "Yes" --> normalize["Normalize execution<br/>provider=searxng · workflow=none<br/>strip content + unknown arguments"]
  normalize --> search["pi-web-access queries SearXNG<br/>bounded results · retries · URL safety"]
  search --> searchok{"All queries succeed<br/>and output stays within budget?"}
  searchok -- "No" --> searchfail["Fail closed<br/>agent_search_failed"]
  searchok -- "Yes" --> toolresult["Return safe titles, snippets and URLs<br/>as the native tool result"]
  toolresult --> budget{"Round, search and deadline budget left?"}
  budget -- "Yes" --> model
  budget -- "No" --> timeout["Fail closed<br/>agent_timeout"]

  text --> success["Emit usage + exactly one<br/>response.completed"]
  compactfail --> failed["Emit response.failed"]
  policyfail --> failed
  searchfail --> failed
  timeout --> failed
  failed["Emit response.failed"] --> cleanup["Bridge releases slot<br/>dispose session/runtime/temporary dir"]
  success --> cleanup
  cleanup --> relay["Hub relays SSE<br/>browser parser accumulates text + sources"]
  publicerror --> uierror["UI shows structured error<br/>explicit Retry / Continue"]
  conflict --> uierror
  busy --> uierror
  relay --> terminal{"Terminal event?"}
  terminal -- "completed" --> commit["Commit assistant answer,<br/>sources and staged checkpoint"]
  terminal -- "failed / aborted" --> rollback["Rollback partial agent turn<br/>discard staged checkpoint<br/>offer explicit retry"]
  custom --> end1([Native Custom flow])
  commit --> end2([Turn complete])
  rollback --> end3([Turn stopped])
  uierror --> end4([Turn rejected])
```

## Turn lifecycle

1. The browser discovers ordinary models through `/api/v1/models`, then
   intersects them with `/api/agent/models`. Any eligible provider/model row
   with a callable Chat Completions route can select Default mode.
2. The browser sends a validated checkpoint, history tail, and new input to
   `/api/agent/chat`. It does not send a system prompt, endpoint URL, API key,
   extension path, or Pi session identifier.
3. The Hub authenticates and rate-limits the request, authorizes the selected
   provider, resolves the exact enabled endpoint or Hub provider relay, and
   forwards the request to the private bridge with its internal bearer.
4. The bridge admits the turn under the per-principal and per-instance limits,
   constructs a request-scoped session, and streams `turn.started`,
   text/search/usage events, and exactly one terminal event.
5. The Pi session calls the resolved vLLM endpoint. If the model requests
   `web_search`, the Hub-owned policy validates the call before
   `pi-web-access` queries SearXNG.
6. Search references are bounded, deduplicated, and safe public HTTP(S) URLs.
   Raw snippets and tool-call internals are not sent to the browser.
7. On success, the browser commits the returned checkpoint and assistant
   sources to its visible history. On abort, timeout, policy failure, search
   failure, or model failure, the turn is explicit and is never replayed.
8. The bridge disposes the Pi session and releases its transient admission and
   idempotency state. No server-side conversation is persisted.

## Safety and failure invariants

- `PI_AGENT_INTERNAL_TOKEN` is per-instance, at least 32 UTF-8 bytes, and is
  never logged or exposed to the browser.
- Agent mode is a required capability. The Hub derives availability from the
  bridge configuration, health/policy/SDK probes, and eligible provider/model
  routes; fresh eligible conversations use Agent mode by default when those
  capabilities are healthy.
- The bridge receives the already-resolved provider URL and credential only in
  memory; clients cannot choose either value.
- The effective Pi tool allowlist is exactly `web_search`; built-in Pi tools
  and unrelated `pi-web-access` surfaces are disabled.
- Search is forced to SearXNG with bounded query count, query size, result
  count, and response size. Partial transport failures fail closed.
- A total turn deadline covers queue admission, session construction, model
  calls, searches, compaction, and cleanup.
- Abort and disconnect are propagated to the bridge/session. Late promises
  cannot emit success, usage, or a second terminal event.
- The Hub remains available when the bridge, vLLM, or SearXNG is unavailable;
  only agent discovery/turns are degraded.
- Default mode accepts bounded user text/image content. It replays retained
  user images through the in-memory Pi session and passes current-turn images
  through `AgentSession.prompt(..., { images })`. Custom mode continues to use
  the existing native provider dispatcher and never goes through Pi.

## Development and deployment checklist

Changes to this feature should be made on the dedicated
`feat/pi-web-search-agent` branch/worktree. Before publishing a version:

```bash
cd /Users/ryo/Projects/ai-proxy-hub-pi-agent
pnpm --filter @hub/pi-agent test
pnpm --filter @hub/pi-agent build
pnpm --filter @hub/server test
pnpm --filter @hub/server build
git diff --check
```

The Pi package and the Hub share the repository lockfile, but the Pi bridge is
built as its own deployment image from `deploy/pi-agent/Dockerfile`. The root
Hub image must not acquire Pi runtime behavior merely because the workspace
package exists. The Compose sidecar remains private, unprivileged, stateless,
and independently health-checked.

When the feature's runtime boundary, route contract, provider allowlist,
storage ownership, or deployment topology changes, update the embedded Mermaid
diagrams and the corresponding owner spec in the same change.
