# Codex Standalone Web Search

Status: Approved target design. The user approved this detailed standalone
contract and authorized TDD implementation. CURRENT behavior is tracked by
the implementation and acceptance tests; no deployment is authorized.

This document owns the Codex standalone search API, `bl` / `bl-preview` /
`bl-local` configuration, installer/manual copy, compatibility tests, and
search-specific
observability. Browser Chat's Pi agent/search policy remain owned by
`22-target-web-search-adapter.md`; native forwarding remains owned by specs
10, 11, and 12 and is unchanged.

## Decision and Scope

TARGET: Codex's client-executed `web/run` calls the Hub's `/alpha/search`.
The Hub executes bounded SearXNG search without an additional model/Pi agent
loop. Codex returns the response text to its model as `function_call_output`.

The first release is a **search-only subset**, not a complete browser:

- Support text `commands.search_query` and `commands.response_length`.
- Support bounded domain filters and the freshness buckets defined below.
- Do not fetch result pages or implement `open`, `click`, `find`,
  `image_query`, `screenshot`, `finance`, `weather`, `sports`, or `time`.
- Unsupported commands return an explicit recoverable tool-level explanation;
  never silently execute only the supported half of a mixed request.
- Do not intercept hosted `web_search` in `/responses`, translate native
  protocols, or change model catalogs to advertise a hosted search tool.

Stock Codex's schema advertises more than this subset. The Hub endpoint cannot
narrow that schema. Installer/manual copy must disclose this limitation, and
search output includes a stable capability notice stating that only
`search_query` is supported and page operations are unavailable.

## Compatibility Baseline

Verified source baselines:

- Previous spec: commit `da20788df913189878ebca7f4963d8a363ee6bf2`.
- Implementation: tag `rust-v0.162.0`, commit
  `c1382380de69521303b416720a52f42d51af6248`.

Both use the current provider's API configuration/auth and relative path
`alpha/search`, not a fixed OpenAI URL. Responses are ordinary JSON, not SSE.
HTTP/response decoding failures map to `FunctionCallError::Fatal`; consequently
valid-but-unsupported operations use an HTTP 200 envelope with a clearly marked
tool limitation. Infrastructure/auth/malformed-envelope failures remain real
HTTP errors, not empty successful results.

## Public API and Authorization

TARGET:

| Route | Purpose |
| --- | --- |
| `POST /api/v1/alpha/search` | Hub-owned standalone search. |
| `POST /api/{provider}/v1/alpha/search` | Same contract, pinned provider/model authorization for provider-scoped base URLs. |

Use existing public API-key authentication and text-request rate limiting.
Trusted-LAN identity and IP limiting retain their existing semantics.

Before any backend work or limitation response, resolve `model` using the
existing Responses resolver. Unscoped resolution follows spec 12 priority;
scoped resolution pins the provider. Require a currently callable Responses
model authorized for that key. Preserve resolver statuses/codes and never fall
back after selecting a provider. Resolution makes no inference request. No
additional search-specific permission is introduced in this tranche.

## Request Contract

Accept a JSON object following Codex `SearchRequest`:

| Field | Handling |
| --- | --- |
| `id` | Required nonempty string, at most 256 Unicode code points; opaque thread/session ID, not a call ID or trusted principal. |
| `model` | Required nonempty string; resolve as above. |
| `commands` | Required nonempty object; validate supported subset or return a limitation. |
| `input` | Optional string or array of JSON objects; compatibility context only, not query-generation input. |
| `reasoning` | Optional null or object; compatibility metadata, never causes inference. |
| `settings` | Optional null or object; validate as below. |
| `max_output_tokens` | Optional positive safe integer; additional output budget, never overrides server caps. |

Cap request bodies at 256 KiB **before** the general 32 MiB JSON parser;
reject oversized bodies before buffering/parsing the entire payload.
Malformed JSON/types, missing required fields, and unknown top-level fields
return `400 codex_search_invalid_request` without reflecting body content.

`input` can contain private recent conversation text. Discard it after shape
validation; never send it to SearXNG/the private search service or put it in
logs, errors, metrics, request metadata, or caches.

### Commands and Settings

`search_query` is an array of 1..2 objects. Each accepts only:

- `q`: nonempty trimmed string, at most 512 Unicode code points.
- `domains`: optional list of at most 8 filters, canonicalized/validated using
  spec 22's domain policy.
- `recency`: optional positive safe integer. Exact supported buckets are
  1 / 7 / 30 / 365 days, mapped to SearXNG day / week / month / year.
  Other valid values return a limitation, not silent approximation.

`response_length` is short/medium/long; caps are respectively 2/3/5 results
per query, default medium. Reject over-limit query/filter counts and oversized
query text, rather than silently truncating. Reuse spec 22's validation and
safe-result boundaries, not its browser-turn counters.

`settings.external_web_access` accepts omission, `true`, or `"live"`.
Explicit `false`, `"cached"`, or `"indexed"` returns a limitation without backend
traffic: the Hub does not provide OpenAI's maintained index.

`settings.filters.allowed_domains` / `blocked_domains` use the same bounded
domain policy. Global allows intersect with per-query positive domains;
exclusions win. Enforce effective filters on returned URLs too, with exact-host
or subdomain matching, not naive string suffix matching. Empty intersection
returns explicit no results without backend traffic or widening scope.

`settings.allowed_callers` accepts omission or `["direct"]`. Other valid caller
modes, nonempty `user_location`, and nonempty `image_settings` return a
limitation. `search_context_size` accepts low/medium/high but cannot override
server caps. Malformed supported settings return 400. Unknown command/settings
keys return a limitation, not silent acceptance of broader capabilities.

Mixed supported/unsupported commands execute **no** search. Validate the
envelope and authorization first. Empty `search_query` alone is invalid;
a valid unsupported command alone returns a limitation.

## Response and Failure Contract

All HTTP 200 responses use:

```json
{
  "output": "Bounded formatted text for the model",
  "results": [],
  "encrypted_output": null
}
```

Only `output` supplies model-facing content. First-release `results` stays
empty rather than inventing an undocumented UI result DTO. No encrypted
session-state protocol is required.

Successful output contains the capability notice, query labels, titles,
public URLs, and bounded snippets explicitly marked as untrusted external
content. Empty results explicitly say no results were found. Do not claim
page retrieval, independently verified freshness, or model-verified citations.

Recoverable limitation output starts with `CODEX_SEARCH_UNSUPPORTED:` and
states the unsupported operation/mode and supported alternative. It is logged
as outcome unsupported, never represented as a successful empty search.

| HTTP | Code | Meaning |
| ---: | --- | --- |
| 400 | `codex_search_invalid_request` | Malformed JSON/envelope/supported argument or unusable output budget. |
| 413 | `codex_search_request_too_large` | Ingress cap exceeded. |
| 429 | Existing text limiter response | Public request rate limit. |
| 429 | `codex_search_busy` | Search concurrency exhausted. |
| 503 | `codex_search_unavailable` | Private search runtime unavailable/unconfigured. |
| 502 | `codex_search_failed` | Backend transport/HTTP/result-shape failure. |
| 504 | `codex_search_timeout` | Backend deadline exhausted. |

Authentication and model/provider resolution preserve existing statuses/codes.
Errors never expose query/input, upstream bodies, credentials, or stack traces.
Backend failure is never disguised as a limitation or empty success.

## Runtime Boundary and Limits

TARGET: Add authenticated private `POST /search` to the existing pi-agent
sidecar. Run a bounded search executor directly using the existing internal
bearer secret and operator-owned `PI_SEARXNG_BASE_URL`. Send only Hub-approved
queries/filters/caps, never conversation input or model credentials. The
private endpoint independently validates its payload and enforces limits.

Reuse/extract existing search policy/SearXNG code; do not run `AgentSession`,
inference, compaction, or `/turn`. Search readiness is distinct from SDK/model
readiness: an SDK probe failure must not disable a healthy search executor.
Bridge process failure affects search, not native Responses forwarding.

Use separate standalone counters: at most 2 active requests per authenticated
principal, 4 per instance, no waiting queue. Execute query batches sequentially.
Budgets reset per HTTP request, not client `id`; IDs cannot reset principal
admission. One request has a 20-second total backend deadline covering both
queries, retries, and backoff. Reuse spec 22's retryable failure classes and
operator retry setting, always passing only remaining request budget.
Disconnect abort propagates Hub → bridge → SearXNG; release slots on every
terminal path.

Output is capped at 64 KiB UTF-8 and optional caller token budget using the
resolved model's approved accounting strategy. Unknown accounting uses UTF-8 byte count as a conservative upper bound
for byte-tokenizer output; bytes are capped by the supplied token budget,
not a claimed exact count. Truncate on valid
text boundaries and retain the capability notice/whole result entries where
possible. Reject a budget that cannot fit the notice before querying.

Apply spec 22's safe public-result URL policy. No result-page fetch or new
arbitrary-URL egress capability is introduced. Malformed backend payloads
must not become a successful zero-result search.

## Profiles and Copy

TARGET: Shell/PowerShell installers and manual page derive config from
`codexSetup`, for both existing profiles:

```toml
web_search = "live"

[features]
standalone_web_search = true

[model_providers.bl]
supports_standalone_web_search = true
```

The example shows only new fields; provider table names follow the existing
profile's provider key. Preserve existing provider/auth/model settings and
TOML scope: all root keys precede the first table.

Ship endpoint and profile changes together. Existing disabled installations
need regeneration/reinstallation; server changes do not rewrite user config.
Copy discloses client baseline, live-only/search-only support, and that queries
reach the configured SearXNG engines. Catalog fields `use_responses_lite`,
`supports_search_tool`, and `web_search_tool_type` retain existing defaults;
`supports_search_tool` is not the standalone switch.

## Observability and Usage

Record each authenticated search independently of Responses: request ID,
API-key identity, resolved provider/model, route, outcome, query/result counts,
duration, and bounded error class. Mark `codex_standalone_search` and distinguish
success, empty, unsupported, failure, and abort.

Never merge with another request using client `id`, fabricate token usage,
infer costs from output budgets, or count private bridge traffic as another
customer call. Token fields stay unknown/null. Usage presentation distinguishes
search from inference while preserving existing inference token/cost totals.
Any shared usage changes follow spec 46 for both user/admin consumers.

## Preflight, TDD, and Delivery

This contract was approved. Implementation starts with failing tests:

1. Pinned Codex request/response fixtures, including IDs, recent input,
   omitted/null fields, and text tool output.
2. Both route forms; auth, Responses authorization, provider/model denial,
   trusted-LAN behavior, and rate limiting.
3. Body cap before general parsing; malformed JSON/envelopes; exact supported
   query/filter/freshness/length behavior.
4. Unsupported/mixed commands and modes: marked text, no backend traffic;
   infrastructure failures remain HTTP errors.
5. Private auth, safe backend/results, domain intersection/exclusion, empty
   versus malformed results, deadlines/retries/abort, concurrency isolation,
   and cleanup.
6. No inference/Pi loop, no input/credential leakage, null token usage, and
   unchanged native Responses behavior.
7. Both installers/profiles/manual page; correct TOML scope and switches,
   preserved auth/catalog behavior, updated English/Chinese copy.
8. Manually initiated Admin preflight: private search readiness, authorized
   Responses model discovery, and one bounded real query. Passive health does
   not run search/inference. Search failure does not disable native routes.

Implementation also updates the route map, architecture Mermaid source,
deployment private-endpoint/readiness contract, and relevant preflight/usage
owner documents by reference, without duplicating this contract. Render-check
all committed Mermaid blocks before review. Run focused tests and affected
builds, then repository verification. Feature approval alone does not authorize
Preview/production deployment; separate release gates remain in force.

## Source References

- [Tool registration/dispatch](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/ext/web-search/src/tool.rs)
- [Extension/modes](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/ext/web-search/src/extension.rs)
- [Standalone/hosted selection](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/core/src/tools/spec_plan.rs)
- [Wire types](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/codex-api/src/search.rs)
- [HTTP endpoint](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/codex-api/src/endpoint/search.rs)
- [Recent context](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/ext/web-search/src/history.rs)
- [Function output](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/ext/web-search/src/output.rs)
