# AI Proxy Hub Overall Spec

Status: Draft for review.

This spec describes the code that exists today and the target design for the
multi-provider refactor. It is intentionally split into short module files so
review can happen close to the relevant behavior.

Review happens inline in module spec files. Reply against `QUESTION:` and
`CONFLICT:` markers directly; approved decisions are folded back into the owner
spec before implementation starts. Before moving to TDD, scan module specs for
open or unfurled review markers:

```bash
rg -n "ANSWER:|QUESTION:|CONFLICT:|TODO:" docs/spec
```

Each concept should have one owner spec. Other specs should refer to the owner
instead of copying the same rule.

## Review Markers

- `CURRENT:` documents behavior observed in the current code.
- `TARGET:` documents behavior we intend to implement after review approval.
- `QUESTION:` is an unresolved decision for review.
- `CONFLICT:` marks current behavior that disagrees with an existing principle
  or target decision.
- `TODO:` marks a known future extension that is not part of the immediate
  implementation.

## Spec Index

| File | Scope |
| --- | --- |
| [docs/spec/00-overview.md](docs/spec/00-overview.md) | Product scope, architecture boundaries, current vs target provider model. |
| [docs/spec/01-runtime-auth-storage.md](docs/spec/01-runtime-auth-storage.md) | Runtime config, setup files, API keys, admin sessions, auth matrix. |
| [docs/spec/02-storage-db-schema.md](docs/spec/02-storage-db-schema.md) | SQLite app DB schema, API-key migration, provider permission rows, request/session tables. |
| [docs/spec/10-public-api.md](docs/spec/10-public-api.md) | Public API route contracts and target multi-provider route behavior. |
| [docs/spec/11-proxy-surfaces.md](docs/spec/11-proxy-surfaces.md) | Copilot, OpenAI-compatible surfaces, SSE, image upstream forwarding. |
| [docs/spec/12-target-provider-routing.md](docs/spec/12-target-provider-routing.md) | Provider registry, compatibility routing, model resolution, aggregate resources. |
| [docs/spec/13-logging-protocol.md](docs/spec/13-logging-protocol.md) | Structured runtime logging protocol, provider diagnostics, log event boundaries. |
| [docs/spec/20-target-self-host-vllm.md](docs/spec/20-target-self-host-vllm.md) | `self-host` vLLM provider discovery and same-protocol forwarding. |
| [docs/spec/21-target-comfyui.md](docs/spec/21-target-comfyui.md) | Native ComfyUI media gateway and workspace authentication. |
| [docs/spec/22-comfyui-operations-and-plugins.md](docs/spec/22-comfyui-operations-and-plugins.md) | Shared ComfyUI operations, plugin delegation, and queue observability. |
| [docs/spec/23-target-copilot-subscription-auth.md](docs/spec/23-target-copilot-subscription-auth.md) | Admin-managed GitHub Copilot device OAuth. |
| [docs/spec/24-hardware-monitor.md](docs/spec/24-hardware-monitor.md) | Multi-target physical hardware telemetry, aggregation, Realtime/History UI, and global selectors. |
| [docs/spec/30-usage-accounting.md](docs/spec/30-usage-accounting.md) | Request log schema, cost calculation, usage APIs, provider usage target. |
| [docs/spec/40-web-admin-clients.md](docs/spec/40-web-admin-clients.md) | User SPA, admin SPA, client-side assumptions that affect API contracts. |
| [docs/spec/55-agent-workspace.md](docs/spec/55-agent-workspace.md) | One-page Pi harness: Chat, Settings, Sessions, native Pi controls, image input, persistent goals and background continuation. Implementation status and acceptance are owned there. |
| [docs/spec/56-sparkdash-companion.md](docs/spec/56-sparkdash-companion.md) | Native engine-monitoring slots and SparkDash-inspired device cards; real Strata/TensorFold metrics. |
| [docs/spec/90-tdd-plan.md](docs/spec/90-tdd-plan.md) | Spec-driven and TDD workflow plus required red tests. |

## Global Principles

1. Public protocol surfaces should map to upstreams that natively speak the
   same wire API. New work must not add avoidable protocol translation. The
   explicit Codex Chat Completions bridge is the narrow, tested exception.
2. Public routes support both unscoped compatibility endpoints such as
   `/api/v1/messages` and provider-scoped endpoints such as
   `/api/{provider}/v1/messages`. Unscoped endpoints are only URL syntax
   sugar: they select the first usable provider by priority, then internally
   behave as the equivalent provider-scoped endpoint. Provider-scoped endpoints
   select the URL provider directly.
3. API-key auth and admin-session auth are separate systems. Admin APIs manage
   proxy configuration; concrete user APIs are API-key scoped.
4. `/api/v1/models`, `/api/extra`, and `/api/usage` are proxy-owned
   compatibility resources. They are not raw upstream passthrough routes.
5. Image generation and ComfyUI media generation are separate media
   features. They are not part of the LLM provider model unless a later spec
   explicitly adds media providers.
6. Development changes in this repo follow spec-driven review first, then TDD:
   write/update spec, get review approval, write failing tests, implement the
   smallest code change, verify, then summarize.

Approved cleanup: remove the legacy `/api/v1/messages` protocol-translation
path described in [docs/spec/11-proxy-surfaces.md](docs/spec/11-proxy-surfaces.md).
