# Logging Protocol Spec

Status: Draft target design. This file owns structured runtime logging and
diagnostic event protocol.

## Scope

TARGET: Runtime logs are structured diagnostic events emitted by ai-proxy-hub
for operators and admin diagnostics. They are not the same as request usage
accounting rows. Request usage persistence is owned by
`30-usage-accounting.md`.

TARGET: Other specs should name the log event they emit and the required event
fields, then reference this protocol instead of defining local logging shapes.

## Event Envelope

TARGET: Every structured runtime log event uses one envelope:

```ts
type LogLevel = "debug" | "info" | "warn" | "error";

type LogEvent = {
  ts: string;
  level: LogLevel;
  event: string;
  message: string;
  requestId?: string;
  apiKeyId?: string;
  provider?: Provider;
  model?: string;
  publicPath?: string;
  upstreamPath?: string;
  status?: number;
  durationMs?: number;
  errorCode?: string;
  details?: Record<string, unknown>;
};
```

TARGET: `ts` is an ISO-8601 timestamp. `event` is a stable machine-readable
snake_case name. `message` is a short human-readable summary.

TARGET: `details` is for sanitized structured context only. Do not put secrets,
raw request bodies, raw response bodies, auth headers, tokens, API keys, or full
upstream error payloads in `details`.

TARGET: The logger applies best-effort redaction for obvious sensitive
`details` keys such as auth headers, tokens, API keys, secrets, passwords, and
raw/request/response bodies. Callers still should not pass sensitive data.

TARGET: Provider diagnostic reasons must not include URL credentials. Any
provider base URL included in an error message or `details.reason` must be
sanitized before logging so `user:password@host` cannot leak through a generic
string field.

## Required Event Families

TARGET: Provider availability and catalog diagnostics use these events:

| Event | Level | Purpose |
| --- | --- | --- |
| `provider.catalog.refresh_failed` | `warn` or `error` | A provider catalog refresh failed. |
| `provider.catalog.refresh_succeeded` | `debug` or `info` | A provider catalog refresh succeeded. |
| `provider.unavailable` | `warn` | A configured provider is unavailable for model resolution or forwarding. |
| `provider.recovered` | `info` | A previously unavailable provider became available. |

TARGET: Request forwarding diagnostics use these events:

| Event | Level | Purpose |
| --- | --- | --- |
| `request.forward.started` | `debug` | A concrete provider-scoped upstream request is about to start. |
| `request.forward.succeeded` | `debug` | Upstream request completed successfully. |
| `request.forward.failed` | `warn` or `error` | Upstream request failed, timed out, or returned malformed data. |
| `request.stream.aborted` | `info` | Client disconnected before stream completion. |
| `request.upstream.request_dispatched` | `debug` | The proxy sent a concrete request to the resolved upstream. |
| `request.upstream.response_received` | `debug` or `warn` | The proxy received the upstream response, including safe capacity/rate-limit diagnostics. |
| `request.upstream.connection_failed` | `error` | The proxy could not establish or complete the upstream HTTP request. |
| `request.upstream.stream_error` | `warn` | A successful HTTP stream contained a structured upstream SSE failure or error event. |
| `proxy.rate_limit.rejected` | `warn` | The proxy rejected a request before provider resolution because its local limiter fired. |

TARGET: Each `/api/*` request receives a bounded `X-Request-Id` response header.
The same ID is used by all forwarding and rate-limit events for that request.
An incoming safe `X-Request-Id` may be preserved for client-side correlation;
otherwise the proxy generates a UUID.

TARGET: `request.upstream.request_dispatched` details may contain only
sanitized target host/path, protocol, stream flag, request byte count, and a
SHA-256 body fingerprint. They must not contain request bodies, auth headers,
API keys, or URL credentials.

TARGET: `request.upstream.response_received` details may contain status,
sanitized target host/path, response byte count/fingerprint, content type,
`Retry-After`, upstream request ID, selected `X-RateLimit-*` headers, stream
timing (`headersDurationMs`, `firstByteDurationMs`, `firstEventDurationMs`),
and a stream event count. It may also contain primitive error fields
(`message`, `type`, `code`, `param`) extracted from an error response or SSE
failure event. It must not contain the raw response body or credentials.

TARGET: `request.upstream.stream_error` is emitted when a 2xx upstream SSE
response contains an explicit failure/error event such as
`response.failed`. Its details may contain only the sanitized SSE event type,
stream timing, and primitive error fields. A 2xx HTTP status must not be
treated as proof that the model completed successfully.

TARGET: All provider LLM forwarding uses transparent end-to-end header
forwarding rather than a provider-specific allowlist. This includes Claude
Messages, OpenAI-compatible routes, and Codex headers such as `Originator`,
`session-id`, `thread-id`, `x-client-request-id`, and future `x-codex-*` fields.
The shared request boundary is defined in
[`11-proxy-surfaces.md`](./11-proxy-surfaces.md#transparent-request-header-boundary);
it also terminates browser-origin context at the Hub. Provider credentials
are injected after that boundary. Upstream response headers are
forwarded with the corresponding denylist, preserving future routing metadata
without exposing cookies or overwriting proxy-owned correlation/CORS headers.

TARGET: A local limiter rejection must emit `proxy.rate_limit.rejected` before
returning its `429` response. This distinguishes proxy capacity/rate limiting
from a provider-side `429` returned after an upstream request was dispatched.

TARGET: Auth and authorization diagnostics use these events:

| Event | Level | Purpose |
| --- | --- | --- |
| `auth.api_key.invalid` | `warn` | A user API request had missing or invalid credentials. |
| `auth.api_key.provider_disabled` | `info` | A valid key attempted to use a disabled provider. |
| `auth.admin.login_failed` | `warn` | Admin login failed. |
| `auth.admin.session_revoked` | `info` | An admin session was rejected because its session epoch is stale. |

TARGET: Successful forwarding logs stay at `debug`; complete request usage
rows remain the authoritative source for normal success accounting.

```mermaid
flowchart TD
  B["Background provider refresh"] --> P["Emit provider.* runtime event"]
  P --> D["Update in-memory diagnostics"]
  D --> A["GET /admin/api/providers"]

  R["Authenticated user request"] --> F["Resolve and/or forward"]
  F --> L["Emit auth/provider/request runtime event when applicable"]
  F --> U["Write requests usage row for concrete request"]
  U --> S["Usage and admin stats APIs"]

  B -. "no user request" .-> N["No requests usage row"]
```

## Provider Diagnostics State

TARGET: Provider catalog/availability failures are recorded as structured log
events and also update in-memory provider diagnostic state for admin APIs.

TARGET: `GET /admin/api/providers` may expose sanitized provider diagnostics
derived from this state:

```ts
{
  provider: Provider;
  available: boolean;
  lastCheckedAt?: string;
  lastSuccessfulCatalogAt?: string;
  unavailableReason?: string;
  catalogModelCount?: number;
}
```

TARGET: Public APIs such as `GET /api/v1/models` must not include provider
diagnostic warnings in normal responses. They may return partial success while
emitting the provider catalog/availability events defined above.

## Relationship To Request Usage Logs

TARGET: A structured runtime log event does not create a `requests` usage row
by itself. Usage rows are created only for concrete authenticated user API
requests according to `30-usage-accounting.md`.

TARGET: Background provider catalog refresh failures emit provider diagnostic
events but do not create usage rows.

TARGET: If a concrete user request triggers provider resolution or forwarding
failure, the handler should both emit the relevant structured runtime log event
and write the request usage row required by `30-usage-accounting.md`.
