# Web and Admin Clients Spec

The approved [Admin settings and refresh refactor](58-admin-settings-refactor.md)
supersedes the historical Detect/Verify controls below with lightweight Ping,
separates Azure LLM credentials from Foundry media, and defines settings patches,
dirty-navigation protection, shared status LEDs, and opt-in browser regression.

Legacy `/imagegen` and `/imagegen/*` page redirects are removed; the image page is `/app/image`.

## Shared password fields

All browser password fields, including masked API keys, use the shared MUI
`SecretInput`. Values start hidden; the accessible eye toggles visibility
without submitting the form or changing the value. `pnpm lint` rejects raw
password controls outside this component, including in embedded login HTML.
The public App build supplies the standalone field for the server-rendered
Admin form and the static settings mock. Admin retains a native form POST,
`current-password` autofill and a pre-rendered field before JavaScript loads;
the authenticated Admin bundle remains private.

## User App Auth

CURRENT: The user app stores API keys in localStorage under
`ai-proxy-hub.api_key`, with migration from legacy `imagegen.api_key`. A
`?key=...` URL parameter bootstraps the stored key and is removed from the URL.

CURRENT: `/app` is public. Concrete API calls attach `Authorization: Bearer`
except the current config loader.

TARGET: Keep `/app` public, but every concrete API route except documented
health/preflight/web entry routes requires auth.

TARGET exception: With explicit trusted-LAN mode, the app probes `/health`,
skips the API-key login screen, omits the Authorization header, and uses the
same model/extra endpoints against the server-side trusted-LAN identity. The
app and Admin shell must visibly display `[WARN] AUTH OFF · LAN ONLY` through
the shared `TrustedLanBadge` component — the App feeds it translated copy, the
Admin shell the fixed English alarm text; the badge uses the alarm-light
treatment defined in `web/shared/DESIGN.md` and remains visible on mobile. It
must not render an empty model catalog merely because its token string is
empty.

TARGET: The Admin SPA is served without a session only in trusted-LAN mode. Its
state-changing calls use the trusted-LAN CSRF sentinel; normal deployments keep
the existing session-backed CSRF flow.

## Model and Extra Loaders

CURRENT: `web/app/src/config.ts` loads `/api/v1/models` and `/api/{image,tts,comfyui}/config` with the
user API key and caches the result in module memory keyed by that key. Chat and
the dedicated Agent workspace share this cache across SPA route changes. A warm
route mount reuses the config without another catalog request; a full page
reload starts with an empty cache and fetches again. The cache is never
persisted to local or session storage. Catalog invalidations refresh the
authenticated projection while a consumer is mounted.

TARGET: Remove chat model loading from `/api/config`. The user app loads LLM
models from authenticated `/api/v1/models`.

TARGET: Add authenticated `/api/{image,tts,comfyui}/config` for non-LLM image/media config. Any
client-side cache for `/api/v1/models` or `/api/{image,tts,comfyui}/config` must be scoped by API
key or cleared when the token changes.

CURRENT: `/api/v1/models` is the shared provider/model catalog for Chat and
Agent, and the Agent workspace reads only that catalog. The runtime publishes no
model-listing route at all: it receives its authorized models through the
private catalog push, and readiness reads the same shared catalog. Both
workspaces use the same
Provider/Model and Reasoning controls and one persisted model/reasoning choice.
Chat alone adds its Agent search-mode control and system prompt; the dedicated
Agent workspace omits those Chat-only fields.

TARGET: Remove unauthenticated built-in chat fallback. LLM models must come
from authenticated `/api/v1/models`; `/api/{image,tts,comfyui}/config` failure disables or empties
media UI instead of inventing config.

TARGET: When `/api/comfyui/config` advertises `comfyui.enabled`, the app exposes the
ComfyUI page. It is hidden when ComfyUI is absent or disabled and never derives an
upstream URL from client configuration.

TARGET: User-app static UI text lives in `web/app/src/i18n/dict.json` and is
read with `useT()`. New labels, placeholders, and button text in `/app` must
add `en` and `zh` entries instead of hard-coding user-facing copy in TS/TSX.
Dynamic provider/model ids and upstream-declared option values stay raw and
are not localized.

The app i18n lint validates every dictionary entry has nonempty English and
Chinese text and reports Chinese values without Chinese characters unless explicitly reviewed
as language-neutral names, protocol identifiers, examples, or symbols. It also
checks statically referenced translation keys exist. The exceptions record the
exact reviewed value, so changing it requires another review. Dynamic keys and
semantic translation quality still require review.
Shared shell controls accept localized labels from the app; the English-only
admin consumer keeps English defaults. Navigation labels use the app dictionary.

TARGET: One user action has one dictionary key, so its two languages cannot
drift apart per surface. Chat and Agent start a conversation with the same
action and therefore share `chat.button.newChat` (`New` / `新对话`), which also
labels an Agent session that still carries its untouched default title. The
generic reset on Image and TTS keeps `common.new` (`New` / `新建`); it is a
different action and is not the conversation label.

```mermaid
flowchart TD
  K["Stored user API key"] --> M["GET /api/v1/models"]
  K --> APM["GET /api/agent/models"]
  K --> E["GET /api/{image,tts,comfyui}/config"]
  M --> C["Chat model picker"]
  APM --> WS["Web Search eligibility"]
  C --> WS
  WS --> AR["/api/agent/chat when explicitly enabled"]
  C --> D["Dispatcher reads supported_endpoints"]
  D --> L["LLM request to unscoped or provider-scoped API"]
  E --> I["Image/media UI config"]
  I --> X["/api/image/* actions"]
  E --> H["ComfyUI media capability"]
  H --> V["/api/comfyui/* actions"]

  A["Admin session"] --> P["GET /admin/api/providers"]
  A --> PD["POST /admin/api/providers/detect"]
  PD --> P
  A --> G["GET /admin/api/keys"]
  P --> T["Provider toggle labels/state"]
  G --> T
  PD --> N["Catalog invalidation only"]
  N --> R["Single-flight authorized revalidation"]
  R --> M
  R --> P
```

This diagram is client-owned only. Public route contracts remain owned by
`10-public-api.md` and provider resolution remains owned by
`12-target-provider-routing.md`.

## Chat message display

The Chat message presentation toggle and its security/test contract are owned by
[`43-chat-markdown-rendering.md`](./43-chat-markdown-rendering.md). This client
spec only defines the Chat API/model-selection behavior; it must not duplicate
the rendering-mode rules.

## Chat Dispatcher

Native Responses `response.failed` and `error` SSE events fail the turn even
after HTTP 200 headers have arrived. The App surfaces the upstream error through
its normal failed-turn UI rather than persisting an empty successful answer.

The Pi-backed Default mode uses its own proxy-owned agent route rather
than this native-protocol dispatcher. The mutually exclusive Default/Custom
mode contract, first-submit locking, system-prompt behavior, separate
`/api/agent/models` eligibility, SSE presentation, source handling,
cancellation, and stateless canonical-context behavior are owned by
[`22-target-web-search-adapter.md`](./22-target-web-search-adapter.md).

CURRENT: Chat history uses the browser cache and is mirrored to the Hub per
API key; synchronization and authoritative storage are owned by
[`47-client-history-cloud.md`](./47-client-history-cloud.md). Ordinary native
requests are stateless at the Hub: the client sends the full visible transcript
again on each turn. There is no server-side inference session. Shared history
actions and title behavior are owned by
[`49-workspace-history-template.md`](./49-workspace-history-template.md).

TARGET: Default mode uses the same per-key Chat history entry model. The
browser retains the complete visible transcript. Before compaction, each
agent turn sends the complete prior successful
user/assistant transcript, bounded assistant source references, and the new
user input. After automatic compaction, the browser keeps the full visible
transcript but sends its portable checkpoint plus the uncompacted successful
tail. Pi's request-scoped in-memory state is discarded when the turn ends; no
server inference session exists. Clearing a Chat entry updates the history
store described in spec 47; it does not clear inference state.
`/api/agent/models` is fetched only
to decide whether the selected ordinary catalog row is eligible for Default
mode; it does not modify or replace `/api/v1/models`.

CURRENT: The chat UI uses `chat.modelEndpoints` from `/api/config` to select a
sender:

- `/v1/messages` -> Anthropic sender.
- `/chat/completions` -> OpenAI Chat sender.
- `/responses` -> OpenAI Responses sender.

CURRENT: If endpoint metadata is missing, it falls back to Claude for unknown
ids and Claude-prefixed ids.

TARGET: Dispatcher should use `/api/v1/models` endpoint metadata, not
`/api/config`. Provider id explains where a model comes from; endpoint metadata
tells the client which wire API to use.

TARGET: `/api/v1/models` rows with `provider` and `supported_endpoints` are
enough for the web app to choose sender/protocol. Do not require
provider-scoped URL convenience fields.

TARGET: The user app must preserve distinct selectable rows when
`/api/v1/models` returns duplicate model ids from different providers. A
selection may use a local stable key such as `provider:modelId`, but request
bodies must still send the upstream model id exactly as returned by the
catalog. When the selected row has a provider, the dispatcher should call the
provider-scoped URL form so the user's explicit selection is honored.

TARGET: The chat model selector is a Provider/Model selector. Every selectable
row is represented in client state as provider plus upstream model id, not as a
bare model id. The visible label must include provider for every row, even when
only one provider currently exposes that model id.

TARGET: Chat-Completions request construction must not force Copilot-specific
request fields onto `self-host`. When the app exposes a max-token control for
Chat-Completions, `self-host` requests use standard `max_tokens`; Copilot chat
requests may use `max_completion_tokens` when required by that provider. This
is a client request-construction rule only. Server forwarding remains
pass-through as defined in `10-public-api.md`.

TARGET: The chat UI exposes a reasoning control next to the Provider/Model
selector. If the selected `/api/v1/models` row exposes available reasoning
metadata, such as `capabilities.supports.reasoning_effort`, the control shows
the advertised reasoning tiers and a canonical `off` option when the selected
model/endpoint can disable thinking. Other effort labels are shown as their
upstream values. The native value `none` is represented by `off`, not shown as
a separate choice.

TARGET: `off` means disable model thinking, using the selected provider's
native off switch or an equivalent supported setting. It is never forwarded as
a literal effort. When the native protocol uses `none` to disable thinking,
the client maps UI `off` to that value. Hide `none` as a separate choice to
avoid offering two controls with the same meaning. Never silently implement
`off` by omitting a field when that leaves an upstream reasoning default active.
If a reasoning-capable model/endpoint has no verified off mechanism, do not
advertise `off` for that endpoint; document the limitation in its capability
metadata.

Provider mappings:

- OpenAI-compatible Chat Completions and Responses: map `off` to the native
  `reasoning_effort: "none"` or `reasoning: { "effort": "none" }` only when
  the selected model/endpoint advertises or has a verified `none` mapping.
- Anthropic Messages: omit `thinking` and `output_config` for models where
  omission disables thinking. Claude Opus 5, Sonnet 5, and Haiku 5.5 use
  `thinking.type = disabled` with effort capped at `high`; Sonnet 5.5 uses
  `thinking.type = between_tools` at `high` to disable up-front thinking.
  Models that always think, including Fable/Mythos 5 and Opus 5.5, do not
  advertise `off`.
- DeepSeek native Chat Completions and Messages: send
  `thinking: { "type": "disabled" }`; Responses sends
  `reasoning: { "effort": "none" }`.
- Self-host vLLM: use the endpoint's verified `none` mapping; Qwen3.8 maps it
  to `enable_thinking=false` in the deployed compatibility patch.
- The persistent Pi Agent maps `off` to its native `thinkingLevel: "off"` and
  configures the underlying provider mapping so the actual request also
  disables thinking. Request-scoped Agent requests use the same provider and
  endpoint mappings as Chat.

TARGET: When the selected Provider/Model changes, the reasoning selection must
be clamped to an option valid for that selected row.

TARGET: Enabled reasoning sends the selected effort in the native request body
shape used by the selected wire API:

- Anthropic Messages: `thinking: { type: "adaptive" }` plus
  `output_config: { effort: "<effort>" }`.
- OpenAI Chat-Completions: `reasoning_effort: "<effort>"`.
- OpenAI Responses: `reasoning: { effort: "<effort>" }`.

The first web UI tranche must not expose or synthesize `budget_tokens`.

Reasoning controls are frontend request construction only. The proxy still
forwards request bodies without translating protocols.

## Image UI

The Image History action and title contract is owned by
[`49-workspace-history-template.md`](./49-workspace-history-template.md);
its persistence, synchronization, and image-cache specifics are owned by
[`47-client-history-cloud.md`](./47-client-history-cloud.md). This section
owns Image generation/edit behavior rather than redefining history controls.

CURRENT: Image generation uses multipart form data at `/api/image/gen`. Image
edits send multipart body and mirror fields such as model, size, quality, and
format in query parameters so the server can log/route without multipart
parsing.

Image edits use the same endpoint with one or more binary `image` fields.

TARGET: No provider-switch changes in this refactor. Image/media config moves
to `/api/{image,tts,comfyui}/config`.

TARGET: ComfyUI's primary app entry point launches the same-origin native ComfyUI
workspace defined by `21-target-comfyui.md`; it uses ComfyUI's own canvas,
uploads, queue, history, previews, and WebSocket progress. The app also keeps
the fixed authenticated `/api/comfyui/{prompt,history,view}` routes and the
runnable starter workflow as the programmatic/durable-job surface. Neither
surface puts API keys in media URLs or stores workflow definitions on the Hub
server.

TARGET: `/api/image/config` image model config is filtered only by a valid/enabled API
key for now. Do not add separate image permission switches in this refactor.

TARGET: The default image model list is owned by
`52-foundry-media-catalogs.md`. It is exactly the four deployments verified in
the configured Foundry resource (`gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`,
`gpt-image-2`, `gpt-image-1.5`). Retire `gpt-image-2-1` from defaults and
selectable image catalogs; do not resurrect it from stale fallback settings.

CURRENT: The image form does not show a hard-coded model-instability banner.
Availability and errors come from current authenticated configuration and
request results rather than a stale client-side service advisory.

## Client Setup Manuals

TARGET: The Manual navigation exposes focused pages for Claude Code, Codex,
Hermes Agent, and direct media API usage. The media API guidance lives on its
own `/manual/media-api` route and documents image generation, Azure AI Speech,
Foundry TTS, and Breeze TTS with copyable curl examples. Breeze manual content
is owned by [`57-breeze-tts.md`](./57-breeze-tts.md#api-manual).
Hermes guidance lives on its own
`/manual/hermes` route. OpenCode is not advertised in the Manual navigation or
generic Manual page.

The media API page uses the shared full-width square tab band above its
single page-body. Default to Image; a TTS tab contains the Azure AI Speech,
Foundry and Breeze sections. Keep the shared introduction and authentication
instructions visible on either tab. Switching tabs changes only the displayed
documentation, supports the shared keyboard navigation, and does not remove
or rewrite API examples. Localize tab names and their accessible label.

TARGET: Add a dedicated **ComfyUI API / CLI** Manual page at
`/manual/comfyui-cli`, linked from the Manual sidebar and index. This is a
reference and curl-based guide, not a new CLI binary or new backend API.
Use the existing Manual page/table/CopyBlock presentation and English/Chinese
dictionary entries. API contracts remain owned by `21-target-comfyui.md`
and `22-comfyui-operations-and-plugins.md`, with the agent protocol owned by
`comfyui-agent-websocket.md`, not redefined by this page.

The reference separates:

- Hub Bearer-key endpoints: service discovery, native-session creation,
  shared model inventory/download/status/cancellation/deletion, and
  capability-gated plugin actions.
- Native workspace endpoints under `/comfyui/`: workflow submission,
  owned queue/history/cancellation, output fetching, image uploads, node
  metadata, and WebSocket progress. These require the session cookie issued
  by the Hub; adding a Bearer header alone is not native authentication.
- Agent WebSocket `/api/comfyui/ws`: Bearer-authenticated task submission,
  query, cancellation, idempotent retry, binary uploads, and subscribed updates.
  Downloads remain HTTP `/comfyui/view` with the native session Cookie. Label
  the surface as implemented locally; do not imply a production deployment.
- Admin-only operations, clearly labeled as requiring an Admin session and
  CSRF for writes, with a link to `/admin/comfyui` rather than presenting them
  as API-key operations. Document job-detail availability according to the
  deployed version rather than assuming a local implementation is deployed.

Show method, full Hub-relative path, authentication/capability, purpose,
important request fields, and response shape. Native passthrough endpoints
are a curated version-dependent reference, not a promise that every stock
ComfyUI/custom-node route is supported. Explain ownership filtering and
the restricted global clear/free/user-management and plugin operations.
Explicitly identify retired `/api/comfyui/prompt`, `/jobs`, `/history`,
and `/view` routes as unavailable; do not invent replacement task REST or
download routes or expose the configured private backend URL.

The API reference uses the current page origin for its supported URL list.
Describe that
the returned visible `prompt_id` can initially be a Hub job id; it is not
necessarily the final upstream prompt id. Document no backlog count cap,
upstream window two, and 90-day terminal retention without preserving obsolete
limits as instructions. Document agent task idempotency, partial results,
upload cleanup, subscriptions, and HTTP Cookie downloads. No real tokens,
cookies, uploads, workflows, or paid jobs are submitted by documentation or tests.

The guide starts directly with supported URLs and authentication. Each API
expands into parameter and response tables plus concise usage notes. Do not
include a contents navigation, quickstarts, or executable example code. Distinguish
the API-exported graph from the HTTP `{ "prompt": graph }` envelope. Explain
request correlation versus persistent task idempotency, per-item errors, binary
upload acknowledgements and finalization, and replay versus a new render. Include
ownership and deployment-dependent HTTP upload limits. List WebSocket envelopes,
operations, task fields and events as reference tables.

Verification covers route/sidebar/index discovery, both languages,
same-origin URLs, the Bearer-versus-cookie split, current endpoint paths,
parameter tables, WebSocket event fields, retired-route warnings, and
responsive tables.

TARGET: The Claude Code page and public installer configure the Messages base
URL at `/api`, because Claude Code appends `/v1/messages`. Documentation and
generated settings contain only API-key placeholders; installers prompt for or
reuse the local key and never embed a repository-owned secret.

CURRENT: The validated Claude Code 2.1.226 setup uses `opus` as the Claude Code
default alias, `deepseek-v4-flash-0731` for both the primary and background
model, and `qwen3.8-27b-nvfp4` as a direct custom model option. The public manual
shows these real model ids and does not advertise a built-in Claude subscription
model as a fallback.

TARGET: Claude Code effort selection is documented as a native Anthropic
Messages behavior. `--effort low|medium|high|xhigh|max` is sent as
`output_config.effort`; the proxy forwards that field unchanged and records the
selected effort for diagnostics. Effort is independent of the Claude Code
thinking toggle and permission mode. A new session is required after changing
the client configuration.

VALIDATED: Claude Code 2.1.226 sent `low`, `medium`, `xhigh`, and `max` through
`/api/v1/messages` with successful upstream responses. The `max` request was
observed at the Spark vLLM `/v1/messages` boundary and was accepted by the
configured vLLM service.

TARGET: Claude Code generated settings use `opus` and `haiku` as Claude Code
aliases, map both to the preferred allowed DeepSeek model, and expose Qwen as a
direct custom model option when available. The installer discovers every model
available to the key that advertises native Anthropic Messages support and
includes only the real model ids in `availableModels`. The authenticated
`GET /api/v1/models` response is the source of truth for each selected model's
native `/messages` capability. The installer maps the endpoint-specific
`capabilities.supports.reasoning_effort_by_endpoint["/messages"]` list to
Claude Code's `effort`, `xhigh_effort`, and `max_effort` settings and writes
those capabilities for the Opus, Haiku, and custom model entries. It must not
infer `max_effort` from a model name or from the generic vLLM OpenAPI enum. If
discovery is unavailable, the bundled fallback is offline-only and uses the
checked-in model capability profiles; unknown custom overrides use the
conservative no-`max_effort` value.

TARGET: The Claude Code installer and manual page also carry the per-model
context window so sessions can run the deployment's real window. Claude Code
only ships built-in context windows for models it recognizes; every
ai-proxy-hub model id falls through to the client's 200k fallback, so
auto-compact and the VS Code pie chart (which reads the result event's
modelUsage) plan around 200k even though the deployment's window is much
larger. `claudeCodeSetup.ts` is the single source for the known per-model
windows (DeepSeek V4 Flash: 1048576, Qwen 3.8 27B NVFP4: 256000) and for the
1048576 unlisted-model fallback, so the installer and the manual never
diverge.

The installer writes `CLAUDE_CODE_MAX_CONTEXT_TOKENS` following the selected
primary model; the value is session-wide and affects every model in the
session. A discovered row may declare a nominal default
(`context_length`/`context_window`) or a hard cap
(`capabilities.limits.max_context_window_tokens`,
`capabilities.limits.max_prompt_tokens`, `limits.context`, or
`max_model_len`), parsed the same way as the Codex catalog: a declared
default can only lower the recommended window and a cap can only lower it,
so a capped deployment never advertises the full known window. The
installers write the single `~/.claude/settings.json` shared by terminal
and VS Code sessions; there is no separate VS Code-side configuration
surface.

The manual page documents the same per-model table and a verification
command: the result event's modelUsage `contextWindow` must report the
model's real window (1048576 for DeepSeek V4 Flash); a 200000 readout means
the override is not in effect. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` only
lowers where auto-compact starts (clamped to 100000-1000000 and min'd
against the window); the per-response output budget is independent, so
`CLAUDE_CODE_MAX_OUTPUT_TOKENS` is capped at 128000 for models Claude Code
does not recognize.

TARGET: Codex model discovery is API-driven. Installers and manual
configuration set `model_providers.<id>.model_catalog_url` to that provider's
authenticated `/api/v1/models` endpoint, omit `model_catalog_json`, and do not
write or download a local catalog file. Codex sends its provider credential and
`client_version` to this URL; the Hub returns the top-level Codex-formatted `models`
array filtered to the requesting key's provider permissions and current
provider availability. This authenticated catalog is the sole model-picker source.

Profile defaults remain startup preferences, not a copied list of available
models: `bl` and `bl-preview` default to `gpt-6.1-sol`, while `bl-local`
defaults to `qwen3.8-flash-next`. Choosing a profile as the main default copies
its `model`, `model_context_window`, `model_reasoning_effort`, and
`model_reasoning_summary`; leaving the default unchanged preserves current
main model settings. Installer metadata is used only for these startup
preferences and is never served as a model-picker catalog or used as preflight
capability evidence.

Runtime provider catalogs expose newly available models without a Hub release
or local catalog refresh. Codex consumes the same upstream facts through the
format-only adapter owned by [the public catalog contract](10-public-api.md).
There are no runtime family defaults, invented effort levels, model aliases,
known-model context clamps, or name-based visibility rules. Installer profile
preferences are explicit settings, not runtime model facts. Existing explicit
routing aliases remain accepted for backward compatibility but are not
synthesized into the advertised model list.

TARGET: Codex installer and manual provider configuration use
`wire_api = "responses"`, set `model_catalog_url` to the authenticated
provider `/api/v1/models` route, omit `model_catalog_json`, and read the API
key through the provider auth command. The setup command stores or exports
only the credential; it does not download a model list. Manual configuration
must not place a real key in TOML or repository files. The Codex installer's
local profile uses a reserved `.invalid` placeholder unless an operator sets
`CODEX_LOCAL_BASE_URL` on that Hub at runtime. Only configure a private URL
on an instance whose users are allowed to see it. Do not compile LAN domains
into downloadable clients or shared server images.

TARGET: The manual Codex setup page shows three tabbed code blocks — the
key/setup commands, named profile settings, and shared provider registration — each with macOS / Linux /
Windows tabs in that order, and all blocks share the same selection.
The tabs implement the WAI-ARIA tabs pattern: a `tablist` of selectable `tab`
elements driving a `tabpanel`, a roving `tabIndex` in which only the selected
tab stays in the tab order, ArrowRight/ArrowDown and ArrowLeft/ArrowUp moving
the selection with wrap-around, and Home/End jumping to the first and last
tab. Each tablist carries an accessible name identifying the artifact it
selects (setup commands, profile configuration, and shared providers), so the blocks
with identical OS labels stay distinguishable to assistive technology. On
Windows the setup command copies the hidden `Read-Host -AsSecureString`
prompt into the session environment variable `AI_PROXY_HUB_CODEX_API_KEY`
(session only, never written to disk), and the shared provider auth command is
`powershell -NoProfile -Command "[Console]::Write($env:AI_PROXY_HUB_CODEX_API_KEY)"`.
On macOS and Linux the setup command reads the key with a hidden
`read -r -s AI_PROXY_HUB_CODEX_API_KEY` plus `export`, and the auth command is
`/bin/sh -c "printf '%s' \"$AI_PROXY_HUB_CODEX_API_KEY\""`.

TARGET: The page's model-switching section must emphasize the
encrypted-content failure in bold: Codex replays the current conversation's
Responses history, subscription responses may contain encrypted reasoning items
that Qwen/vLLM cannot consume, and the request fails with
"Encrypted content is not supported" (400). It must also document the
workaround — to continue an OpenAI session's work on a self-host model, find
that session's ID, start a new session, switch to the Qwen/DeepSeek model, and
send a prompt such as `continue the work in session <session-id>` — plus the
two simplest ways to find a session ID: `codex resume` (all platforms), and
the rollout files under `~/.codex/sessions/YYYY/MM/DD/` named
`rollout-...-<session-id>.jsonl`, listed recursively newest-first with a
platform-specific command (Shell for macOS/Linux, PowerShell for Windows).
The install section is named after its one-line command form (never
"one-click"), and the default-profile section is marked optional.

TARGET: The Codex API-key/token and named profile files use the `bl.*` prefix
(`bl.token`, `bl.config.toml`, `bl-preview.config.toml`, and
`bl-local.config.toml`). Installers register each provider's authenticated
`model_catalog_url`; they do not create a local model-list file, and the Hub
does not publish an anonymous fallback catalog. The authenticated response
contains a `models` array and applies provider permissions. GPT-5.4 and
GPT-5.4-mini rows use `visibility = "hide"` to remain explicitly selectable
without appearing in Codex's picker.

TARGET: The Codex one-line installers identify the credential prompt as
`Your API key:`. They must not prefix that prompt with the product name; when
an existing token can be reused, the optional replacement prompt is
`Your API key (optional):`.

TARGET: The Codex shell installer reads interactive answers from the
controlling terminal when one is available, not from the script's source
stream. This keeps the documented `sh -c "$(curl ...)"` invocation and
`curl ... | sh` invocation from consuming subsequent installer source as
answers. Non-interactive test runs may continue to provide answers on stdin.

TARGET: Both installers require Python 3.11+ with standard-library `tomllib`
and use the same embedded config validation/merge program. Shell probes
`python3`; PowerShell probes `py -3`, `python3`, then `python`, all through
`PATH` only. The probe is a fast check that stops before touching any file.
When Python is unavailable, stop immediately with an actionable diagnostic that
names the `PATH` requirement and the python.org installer checkbox, and states
that no files were changed. No runtime package download, installer-side
directory search, or third-party TOML dependency is required.

TARGET: The PowerShell installer embeds the shared config program as readable
single-quoted here-string source, not as a Base64 blob, so the generated script
can be reviewed as plain text before installation. Inside a single-quoted
here-string a single quote is literal, so embedded Python quotes need no
escaping; only a line that starts with `'@` closes the literal, and the
generated program contains none. Both installers create `$CODEX_HOME` when it
does not exist; no installer references a catalog directory.

TARGET: The PowerShell installer treats a blank default-selection response as
"Do not change default" and passes an explicit nonempty choice to Python,
including under legacy native-argument passing. Shortcut installation must
support absent or empty shell profiles. Treat shell-profile paths literally
(including brackets), preserve existing contents, and never truncate an
existing profile while checking or registering shortcuts. Reinstallation
must not duplicate shortcut definitions.

TARGET: Codex provider registration is shared configuration, not a
profile-only setting. Both the Shell and PowerShell installers ensure that
`$CODEX_HOME/config.toml` (defaulting to `~/.codex/config.toml`) contains
production `model_providers.bl`, preview `model_providers.bl-preview`, and Matrix
local `model_providers.bl-local` definitions, including their token-file auth
commands. Register all three even
when the user chooses not to change the default model/profile, so clients
resuming a Hub thread without selecting a CLI profile can resolve its
provider ID. Create the main config if it does not exist. Generated named
profiles contain provider references and profile-specific model/catalog
settings; they do not duplicate shared provider definitions.

Existing provider definitions are preserved, including custom endpoints
and auth settings; registration only adds missing definitions. If an
existing definition differs from the installer preset, report that it was
preserved without printing credentials. Never silently replace it or use a
profile-local definition to shadow it. Repeated installation must not
duplicate tables or auth subtables, including when only one Hub provider
is already registered. Recognize TOML-equivalent quoted table names and
valid alternate provider table representations; ambiguous or invalid
configuration must fail with an actionable diagnostic before modifying
existing configuration, rather than appending potentially duplicate tables.

Changing the default to production or preview updates only the corresponding
top-level model/provider/catalog settings owned by the generated profile.
Remove a conflicting top-level `profile` selector only when changing the
default explicitly, so it cannot override the selected model/provider.
It must preserve unrelated settings and tables (including MCP servers,
plugins, hooks, permissions, and other providers) and keep both Hub provider
registrations available. Choosing not to change the default preserves all
existing default-selection settings but may add missing shared provider
definitions; installer messages must distinguish these two operations.
Back up every existing config/profile before changing its content, use
collision-safe backup names, and replace each file atomically. Preserve
existing file permissions and do not embed API-key values in TOML,
diagnostics, or backups of configuration files.

The manual setup page follows the same split: show shared provider/auth
definitions to merge into the user-level `config.toml`, separately from
the named profile's model/provider/catalog settings. Document
`$CODEX_HOME`, registration without changing the default model, preservation
of existing provider definitions, and reopening the App thread after
registration. Keep both supported languages and OS-specific auth commands
consistent with this contract. Explain that manual session-environment auth
also requires the App to inherit the key; recommend installer token-file auth
for persistent access. Do not instruct users to overwrite their
entire main config with a named profile.

Regression verification covers fresh installation, registration with
unchanged defaults, production/preview default selection with unrelated
settings preserved, partial/existing registrations, repeated installation,
quoted/alternate valid TOML representations, invalid-config refusal,
backup preservation, and paths containing spaces, quotes, and backslashes.
Execute generated Shell scripts in isolated homes; execute PowerShell
scripts when a PowerShell runtime is available, otherwise explicitly report
that runtime verification is unavailable. Verify generated TOML by parsing
it, and verify manual-page content against the shared setup helpers.
PowerShell runtime tests must execute the complete generated script via
`Invoke-Expression`, with only interactive answers substituted and all writes
redirected to temporary Codex/shell profiles. Cover empty profiles, literal
special-character paths, repeat installation, token reuse, all default choices,
and blank choices under both Standard and Legacy native-argument modes.
Allow an explicit `PWSH_BIN` runtime path; a missing optional runtime must
produce visible skipped tests rather than claiming runtime verification.
PowerShell 7 tests on macOS do not establish Windows PowerShell 5.1 compatibility.

## Usage UI

CURRENT: The user usage view calls `/api/usage/summary`, `/daily`, and
`/recent` with Bearer API key. It exposes separate LLM, image-generation, and
ComfyUI usage tabs using the optional `surface` filter and expects numeric
token and cost fields.

TARGET: After request-log migration, usage UI consumes `provider` and
`endpoint`/`publicPath` fields from usage responses instead of inferring
endpoint from model id.

TARGET: Usage UI must tolerate nullable token fields for rows where upstream
usage is unavailable. Aggregate views may display unknown token values as `0`
only when the API explicitly documents that behavior.

TARGET: API responses continue returning numeric derived cost. Unknown pricing
contributes `0`; no null/unknown cost UI is required in this tranche.

CURRENT: The Recent requests table keeps seven primary columns: time, model,
endpoint, reasoning effort, status, cost, and duration. Hovering or tapping a
row reveals provider/routing, token, cost, TTFT, prefill-rate, decode-time, and
decode-rate details. The detail surface flips above a desktop row when needed,
becomes a bottom sheet at narrow widths, supports tap-to-toggle, and is
available by keyboard focus with Enter/Space toggle and Escape dismissal.
Missing derived values render as unavailable rather than zero.

## Shared App Shell

CURRENT: At desktop widths the shared App/Admin shell occupies the viewport,
keeps the sidebar and top bar fixed, and scrolls each route's `.page-body`
internally. Optional route tabs remain above that scrolling body. At mobile
widths the document resumes normal page scrolling with the sidebar as an
off-canvas drawer. Wide data tables scroll inside their own surface.

CURRENT: The App top bar exposes an accessible MUI light/dark switch beside the
accent-color control. Dark/moon is the left switch state and light/sun is the
right switch state; clicking either the knob or the track toggles the persisted
appearance.

CURRENT: The Admin top bar exposes the same accessible light/dark switch and
persists its independent choice under `ai-proxy-hub.admin.appearance`.

TARGET: The Admin top bar also exposes a global API-key-name visibility switch
with monochrome open-eye and closed-eye SVG icons. It defaults to open/visible,
persists under `ai-proxy-hub.admin.api-key-names-visible`, and applies to every
Admin route and overlay that displays an API-key name (API Keys, usage filters
and chart legends, ComfyUI job owners, and key-settings copy). The closed-eye
state replaces names with a fixed neutral mask and must not reveal the name in
tooltips, confirmations, accessible labels, or modal titles.

## Admin App

CURRENT: The admin SPA uses session cookies and `X-CSRF-Token` for
state-changing calls. It calls:

- `/admin/api/csrf`
- `/admin/api/keys`
- `/admin/api/stats`
- `/admin/api/stats/daily`
- `/admin/api/services`
- `/admin/api/services/ping`
- `/admin/api/sessions/revoke-all`
- `/admin/logout`

CURRENT: `ApiKey` type contains `id`, `name`, `keyPrefix`, `createdAt`,
`lastUsedAt`, and `enabled`.

TARGET: Admin key types include per-provider switches. Admin UI can toggle each
provider independently from global key enablement. Add
`GET /admin/api/providers` for configured provider metadata/availability.

TARGET: API Key Settings groups LLM and Extra provider access separately, in
the order and style specified in Provider status and API-key source controls.
ComfyUI model and plugin management remain distinct child capabilities of its
Extra provider access. Below 480 CSS pixels, access cards become full-width
rows with the provider name and switch aligned horizontally. At wider sizes,
the cards use two, three, or four columns according to the available group
width, with transitions at 494 and 558 CSS pixels of group width. The dialog
has 16 CSS pixels of horizontal viewport margin, 24 CSS pixels of horizontal
padding, and a maximum width of 608 CSS pixels. ComfyUI capabilities
remain visibly nested below its parent. The dialog fits within the viewport,
scrolls its content independently, and keeps its actions available. Desktop
provider cards retain their existing layout and wrap according to the
available width, up to four cards per row, constrained by the dialog maximum
width. A wider viewport must not lose a column at the shared modal padding
breakpoint.

TARGET: Opening API Key Settings loads the persisted switch state for that key.
Saving the modal sends it in the existing `PATCH /admin/api/keys/:id` request as
`capabilities: { "comfyui.plugins.manage": boolean }`; cancelling discards the draft.
Changing the global key enabled switch must not erase the stored ComfyUI capability.
The refreshed key row/settings modal must reflect the authoritative saved value.

TARGET: The switch warning states that installed plugin code and Python
dependencies modify the one shared server runtime used by every ComfyUI user. Turning the
switch on requires an explicit warning acknowledgement in the modal before
Save becomes available; turning it off does not require acknowledgement. In
trusted-LAN mode the switch is disabled and accompanied by `All capabilities
are granted because authentication is disabled`, since API-key-specific grants
are not consulted in that mode.

TARGET: Admin exposes an ComfyUI Operations page and Dashboard summary as defined by
`22-comfyui-operations-and-plugins.md`. The page owns queue, job, service, and
plugin operations; it does not duplicate physical hardware monitoring.

TARGET: Admin usage controls are rendered before the four LLM usage summary
panels. The selected Model and Key scope Input Tokens, Output Tokens, Cache
Read, and Est. Cost; Range and Metric remain chart-only controls. An empty
selection uses the aggregate stats response.

TARGET: Admin exposes the multi-target Realtime and History Hardware Monitor at
`/admin/hardware` as defined by `24-hardware-monitor.md`. Its shared scope,
series, and range selector contract is owned exclusively by that document.

### Server Storage Status (draft; implementation deferred)

Add a compact Server Storage status strip immediately above Provider Status
on the Admin Dashboard, reusing its status-dot visual language. Show available
disk space, total capacity, and available percentage, with a descriptive
accessible status label; do not rely on color alone.

Measure the filesystem containing the Hub's actual data directory
(`AI_PROXY_HUB_DATA_DIR`, or the existing server/data default), which contains
SQLite and persistent ComfyUI staging files. Use the filesystem's bytes
available to the server process, not privileged/reserved free blocks. In a
container this reports the data volume's filesystem, not every host disk.
Do not scan files, report directory size, expose absolute paths, or probe remote
ComfyUI/GPU disks.

Accepted draft thresholds, in order:

- Critical (red): available space <= 2 GiB OR available percentage <= 5%.
- Warning (amber): available space <= 10 GiB OR available percentage <= 10%.
- Healthy (green): neither threshold applies.
- Unavailable (gray): a failed or invalid filesystem probe; never show a stale
  healthy light or present a probe failure as zero free bytes.

An Admin-authenticated read-only `GET /admin/api/server/storage` returns status,
available/total bytes, available percentage, and the check timestamp; failed
probes return an unavailable status with null measurements and no OS/path
details. Retain the existing Admin/trusted-LAN authentication boundary.

Read on dashboard entry and refresh every 60 seconds while the page is visible.
Pause polling while hidden, refresh on return, avoid overlapping requests,
ignore late results after unmount, and keep probe failures independent of
Provider Status and other dashboard data.

Verification must cover thresholds (including exact boundaries), available
versus reserved blocks, safe probe failures, Admin authentication, ordering
above Provider Status, loading/unknown states, human-readable units, and
polling lifecycle. Update the architecture diagram when implementation lands.

TARGET: The admin dashboard includes a Provider Status visualization backed by
`GET /admin/api/providers`. It shows each provider's configured and available
state, sanitized base URL when present, catalog model count, available model
ids with their supported endpoint paths, unavailable reason when present, and
last check/success timestamps. It must not expose provider secrets. The
diagnostics display names are explicitly mapped by provider ID: `Self host`,
`OpenAI`, `Azure`, `DeepSeek`, and `Copilot`; an unrelated provider must not
inherit the Copilot label.
The dashboard status strip also includes Azure OpenAI when present in the provider
catalog and a separate Azure AI Speech entry based only on the configured
state returned by `GET /admin/api/services`; it must not make a token or
synthesis request just to render the status strip.
Below 480 CSS pixels, each LLM and Extra status entry occupies a full-width
row with its name on the left and its accessible status indicator on the right.
At wider viewport widths, retain the existing wrapped status cards.

TARGET: Provider Status model lists are collapsed by default. Each provider
card shows model count immediately and uses a local toggle to expand or
collapse that provider's model id/endpoint list.

TARGET: The Provider Status model-list toggle may be icon-only; it does not
need visible text such as `Models` because the adjacent count already names the
content being expanded.

TARGET: Provider checks use the lightweight Ping contract in
[spec 58](58-admin-settings-refactor.md#ping). Result names derive from the
canonical provider maps; Azure is never labelled as Self-host.

TARGET: Browser catalog invalidations, focus, visibility restoration, online
events, and periodic fallback feed one bounded single-flight revalidation
coordinator per client. A burst is coalesced, an in-flight refresh is not
duplicated, and at most one trailing refresh records an event received while a
request was running. Notifications contain no catalog data; Admin reloads its
session-authorized diagnostics and App reloads each subscribed API-key
projection. Logging out clears cached/in-flight catalog state and request
generation identity so API-key strings are not retained after the session.

TARGET: Saved self-host endpoint actions,
draft previews, enable controls, and cross-view
catalog revalidation follow the single state contract in
[`20-target-self-host-vllm.md#shared-discovery-state`](20-target-self-host-vllm.md#shared-discovery-state).
Dialog-local state must not independently define provider/model availability.

TARGET: Admin navigation contains Providers and Usage catalogs. Providers
uses `/admin/providers` for LLM and `/admin/providers/extra` for Extra; legacy
`?tab=llm|extra` links redirect to the matching canonical path. Extra contains
one provider block per registered Extra provider, not nested catalogs. Migrate
all provider settings, Ping, account, model and service settings there. Usage
has one LLM tab that preserves the former LLM Usage view and shared usage
template. Remove the former LLM usage & settings and Extra settings navigation;
legacy URLs redirect to the corresponding new location. The Providers catalog
fits a 320 CSS pixel viewport without horizontal page scrolling.

TARGET: The Usage tab renders a `Request performance` section under the
analytics grid: one shared selector bar (model — all or single, and
statistic — avg/p95/p99, applied to every chart) above three line charts,
one each for prefill throughput (tokens/s), decode throughput (tokens/s),
and end-to-end time (s). `PerfLineChart` (`@hub/shared`) draws one series
per model over the dense date axis from `GET /admin/api/stats/perf`: filled
dots + broken line segments for the selected statistic, and a hollow
baseline dot where a (day, model) has no successful metric-carrying request.
Hover uses the instant shared chart tip; page-level range/model/key filters
scope the API call while the performance selectors filter client-side.
Measurement ties to each chart's frame presence: when a selection empties a
chart (e.g. a non-streaming-only model on prefill/decode) the plot node
unmounts, and selecting a data-bearing model again re-measures and re-renders
the svg — the empty state never strands the chart after a model switch.

TARGET: The Providers catalog Extra tab exposes Azure / Foundry, Azure AI Speech,
Breeze TTS, and ComfyUI configuration separately from LLM provider controls.
Each Extra provider Ping uses the lightweight, read-only native check defined by
[spec 58](58-admin-settings-refactor.md#ping). Ping must not enqueue image,
video, speech, or workflow work and must not return service secrets.

TARGET: The Dashboard's manually initiated dependency-tree preflight, including
conditional real image generation and ComfyUI connectivity checks, is owned by
`42-admin-preflight.md`. It is intentionally separate from the lightweight
Ping action owned by spec 58.

TARGET: API-key settings present provider access controls as described in
[Provider status and API-key source controls](#provider-status-and-api-key-source-controls).

TARGET: The Admin SPA shows every registered provider even when credentials are absent.
Preflight profiles and persisted reports must not hide unconfigured providers.

TARGET: Usage by Model rows can expand a Detail row using the same expandable
row affordance used by API Keys. The Detail row shows cost/request/token
breakdowns for reasoning levels when the stats API includes reasoning
breakdown data.

TARGET: Admin mock or development fixtures used for the dashboard include
reasoning breakdown data so the Detail UI can be reviewed without hand-editing
production request logs.

TARGET: The API Keys table shows a single total token column. Hovering the
token total reveals input, output, cache read, and cache write token
subtotals. It does not show separate token subtype columns in the main row.

TARGET: The API Keys table has no separate Status column. The key-level
enable/disable control itself communicates current state and action: enabled
keys show a green `Enabled` button that changes to a yellow `Disable` intent
on hover; disabled keys show a red `Disabled` button that changes to a yellow
`Enable` intent on hover. The existing disable confirmation modal behavior is
unchanged.

## Admin Security Boundary

CURRENT: Admin static assets are served behind the admin session boundary
defined in `01-runtime-auth-storage.md`. The admin cookie path is `/admin`, so
it is not sent with `/app` or `/api` calls.

TARGET: Keep this separation. `/admin/api/providers` must not leak provider
secrets or auth headers. A sanitized base URL and short unavailable reason are
acceptable for admin diagnostics.

### DeepSeek Harness client

The user manual includes DeepSeek Harness setup for custom provider entries.
Each entry uses a provider-scoped Hub base URL and the user's Hub API key, not
an upstream key. Document how to discover or select canonical models, configure
Chat Completions compatibility and thinking controls, and use separate entries
for different providers/protocols. The official-provider configuration and
collision semantics are owned by [provider routing](12-target-provider-routing.md).

For the official `deepseek` provider, the browser chat's explicit Off selection
must disable thinking on the chosen native protocol, not merely omit the effort:
Chat Completions and Messages use `thinking.type = disabled`, Responses uses
`reasoning.effort = none`. Enabled Messages uses `thinking.type = enabled` and
`output_config.effort`; Chat Completions uses `thinking.type = enabled` with
`reasoning_effort`. Its Chat output cap uses `max_tokens`. Other providers'
request shapes remain unchanged. The request-scoped web-search agent and the
isolated Pi harness must retain provider identity and use the same permission
and scoped routing boundaries.

### Provider status and API-key source controls

The dashboard status strip and API-key selector use the same compact card
style and two vertically stacked groups: LLM and Extra. All registered providers
are shown, including unconfigured providers. LLM is ordered Self-host first,
then alphabetically by display name; Extra is alphabetic by display name.
Dashboard cards show status lamps; API-key cards instead show access switches.
Registered provider names come from the canonical registry even when cached
diagnostics contain older labels. Names wrap without truncation. A ComfyUI card contains nested model and plugin
capability switches, retaining values while its parent is disabled and retaining
the existing plugin risk acknowledgment. A disabled key disables all edits
without clearing them. Trusted-LAN mode explains that authorization is bypassed, displays the
effective grants, and disables editing these controls without altering saved
permissions. Provider configuration blocks use the same
visual language and consistent state and action copy. Applying persists the
draft; cancelling makes no change.

## Progressive Web App Shells

CURRENT: `/app` and `/admin` are responsive browser SPAs but do not advertise
installable Web App metadata.

TARGET: Each SPA is independently installable as a Progressive Web App (PWA).
The user app uses name `AI Proxy Hub`, short name `AI Proxy`, scope
`/app/`, and start URL `/app/`. Admin uses name `AI Proxy Admin`, short name
`AI Admin`, scope `/admin/`, and start URL `/admin/`. Both use standalone
display mode and must not install the other surface as part of their scope.
Admin's manifest link sends same-origin credentials because the static admin
surface is session-gated.

TARGET: Each surface ships regular 192/512 PNG icons plus a 512 maskable
Android icon. PWA metadata must not change authentication boundaries or
introduce a service worker. Browser-managed loading remains the first version's
update strategy; a later offline cache proposal must separately define API, SSE,
and asset cache rules.
