# Direct API requests

This page documents the existing authenticated HTTP API. It does not add
routes or change request handling.

Set the base URL and API key once:

```bash
BASE="https://ai.matrix.example.invalid"
API_KEY="cpx_..."
```

All routes below require:

```http
Authorization: Bearer cpx_...
```

## Discover models and options

### LLM models: `GET /api/v1/models`

```bash
curl -s "$BASE/api/v1/models" \
  -H "Authorization: Bearer $API_KEY"
```

Use the response as the source of truth for LLM requests:

- `data[].id` is the exact `model` value.
- `data[].provider` is the provider-scoped URL segment, when one is needed.
- `data[].supported_endpoints[].path` lists the callable protocol:
  `/chat/completions`, `/responses`, or `/messages`.
- For reasoning, prefer
  `data[].capabilities.supports.reasoning_effort_by_endpoint["/chat/completions"]`
  or `["/responses"]`. Fall back to
  `data[].capabilities.supports.reasoning_effort` when no endpoint-specific
  list is present.
- `capabilities.supports.input_images_by_endpoint` says whether a model can
  receive images on that protocol.

`reasoning_effort` values are provider/model-specific. Do not assume that
`none`, `low`, `medium`, or `xhigh` is available; use the list returned for
the selected model and endpoint. For example, `none` is a real no-thinking
value when Qwen3.8 advertises it; it is not the same as omitting the field.

### Image models: `GET /api/extra`

```bash
curl -s "$BASE/api/extra" \
  -H "Authorization: Bearer $API_KEY"
```

Use `image.models` for the allowed configured image deployment ids and
`image.defaultModel` when no model is selected. This endpoint does **not**
provide a complete image-parameter schema. For image parameter values not
listed below, check the documentation for the configured Azure/OpenAI
GPT-Image provider and deployment. Do not infer image options from
`/api/v1/models`.

## Chat Completions

### Route

```http
POST /api/v1/chat/completions
Content-Type: application/json
```

To force a provider, use:

```http
POST /api/{provider}/v1/chat/completions
```

`{provider}` must be the `provider` returned by `/api/v1/models`. The
unscoped route resolves a provider that supports the requested model and
endpoint.

### Request body

The Hub forwards native Chat Completions requests. The upstream provider is
the final authority for provider-specific validation; the Hub does not have a
single global parameter allowlist.

| Parameter | Required | Type | Values / notes |
| --- | --- | --- | --- |
| `model` | Yes | string | Exact `data[].id` from `/api/v1/models`; the model must list `/chat/completions`. |
| `messages` | Yes | array | Chat message objects. See the nested table below. |
| `stream` | No | boolean | `true` for SSE, `false` or omitted for one JSON response. |
| `stream_options` | No | object | Provider-specific. vLLM commonly supports `{"include_usage":true}`. |
| `max_tokens` | No | integer | Maximum output tokens; common for self-host/vLLM. The provider sets limits. |
| `max_completion_tokens` | No | integer | Maximum output tokens when supported by the selected provider. |
| `temperature` | No | number | Provider-supported sampling temperature. |
| `top_p` | No | number | Provider-supported nucleus-sampling value. |
| `n` | No | integer | Number of choices, if supported by the provider. |
| `stop` | No | string or string array | Stop sequence(s), if supported. |
| `presence_penalty` | No | number | Provider-supported penalty. |
| `frequency_penalty` | No | number | Provider-supported penalty. |
| `seed` | No | integer | Provider-supported deterministic seed. |
| `tools` | No | array | Tool definitions; use only when the model advertises/supports tools. |
| `tool_choice` | No | string or object | Common values: `none`, `auto`, `required`, or a specific tool object. |
| `parallel_tool_calls` | No | boolean | Provider-supported parallel tool calls. |
| `response_format` | No | object | Common `type` values: `text`, `json_object`, `json_schema`; verify upstream support. |
| `reasoning_effort` | No | string | One of the values returned by `/api/v1/models` for `/chat/completions`. |
| `include_reasoning` | No | boolean | vLLM/self-host extension; use only if the upstream supports it. |
| `thinking_token_budget` | No | integer | vLLM/self-host extension; use only if the upstream supports it. |

Each `messages` item normally has:

| Field | Required | Type | Values / notes |
| --- | --- | --- | --- |
| `role` | Yes | string | Common values: `system`, `user`, `assistant`, `tool`; the provider may add restrictions. |
| `content` | Yes | string or array | Text, or provider-supported content parts such as `text` and `image_url`. Image input requires the model's `/chat/completions` image capability from `/api/v1/models`. |
| `name` | No | string | Optional participant name, if supported. |
| `tool_calls` | No | array | Assistant tool calls, when returned or sent by a tool-capable client. |
| `tool_call_id` | No | string | Tool result correlation id for a `tool` message. |

Example:

```bash
curl "$BASE/api/v1/chat/completions" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen3.8-27b-nvfp4",
    "messages": [
      {"role": "user", "content": "Reply with exactly OK."}
    ],
    "reasoning_effort": "none",
    "stream": false
  }'
```

If a provider requires a different native field or rejects a field, follow its
own API documentation. The Hub forwards unknown JSON fields unless a protocol
bridge must structurally translate them.

## Responses

Use this route when `/api/v1/models` lists `/responses` for the selected model:

```http
POST /api/v1/responses
Content-Type: application/json
```

The provider-scoped form is `/api/{provider}/v1/responses`.

| Parameter | Required | Type | Values / notes |
| --- | --- | --- | --- |
| `model` | Yes | string | Exact model id from `/api/v1/models`; the model must list `/responses`. |
| `input` | Yes | string or array | Responses input accepted by the selected provider. |
| `stream` | No | boolean | `true` for SSE; `false` or omitted for JSON. |
| `max_output_tokens` | No | integer | Provider-supported output limit. |
| `reasoning` | No | object | For effort control, use `{"effort":"..."}`. |
| `reasoning.effort` | No | string | One of the `/responses` values returned by `/api/v1/models`. |
| `tools` | No | array | Provider/model-supported tools. |
| `previous_response_id` | No | string | Use only when the selected provider supports response continuation. |

For Qwen3.8 on the configured Rebecca vLLM deployment, the advertised
`reasoning.effort: "none"` means thinking is disabled.

Example:

```bash
curl "$BASE/api/v1/responses" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen3.8-27b-nvfp4",
    "input": "Reply with exactly OK.",
    "reasoning": {"effort": "none"}
  }'
```

## Image generation

### Route and content type

```http
POST /api/extra/images/generations
Content-Type: application/json
```

The Hub forwards this request to the configured GPT-Image provider. The
following fields are the values used by the current Hub UI:

| Parameter | Required | Type | Values / notes |
| --- | --- | --- | --- |
| `prompt` | Yes | string | Image description. The provider may impose length/content limits. |
| `model` | No at Hub layer | string | One of `/api/extra` → `image.models`; omitted uses `image.defaultModel`. |
| `n` | No | integer | Current UI range is `1`–`10`; direct requests are ultimately limited by the provider. |
| `size` | No | string | Current UI values: `1024x1024`, `1024x1536`, `1536x1024`. Omit to use the provider default. |
| `quality` | No | string | Current UI values: `auto`, `low`, `medium`, `high`. `auto` is omitted by the UI. |
| `output_format` | No | string | Current UI values: `png`, `jpeg`, `webp`. |
| `output_compression` | No | integer | `0`–`100`; meaningful for `jpeg`/`webp`. |
| `background` | No | string | Current UI values: `auto`, `transparent`, `opaque`. `auto` is omitted by the UI. |
| `moderation` | No | string | Current UI values: `auto`, `low`. `auto` is omitted by the UI. |
| `stream` | No | boolean | Not supported by the Hub image route; it is removed before forwarding. |
| `partial_images` | No | integer | Not supported by the Hub image route; it is removed before forwarding. |

`auto` in the table is a Hub UI sentinel for “omit this field”; omit it in a
direct request unless the configured provider explicitly documents `auto` as a
wire value. The Hub does not validate the complete image schema, so a provider
may accept fewer or additional values.

Example:

```bash
curl "$BASE/api/extra/images/generations" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-image-2",
    "prompt": "A plain black square centered on a white background. No text.",
    "n": 1,
    "size": "1024x1024",
    "quality": "low",
    "output_format": "png"
  }'
```

The response is the provider response, normally an object containing
`data[]` with `b64_json` or a provider-supported image URL.

## Image edits

### Route and content type

```http
POST /api/extra/images/edits
Content-Type: multipart/form-data
```

The Hub does not parse or rewrite the multipart body; it forwards it as-is.
For the configured GPT-Image provider, use:

| Multipart field | Required | Type | Values / notes |
| --- | --- | --- | --- |
| `image` | Yes | file | One reference image. For multiple images, send repeated `image[]` fields. |
| `prompt` | Yes | string | Edit instruction. |
| `model` | Provider-dependent; recommended | string | Use an id from `/api/extra` → `image.models`. Include it because the provider may require it in the multipart body. |
| `n` | No | integer | Current UI range is `1`–`10`; provider limits apply. |
| `size` | No | string | `1024x1024`, `1024x1536`, or `1536x1024` in the current UI. |
| `quality` | No | string | `auto`, `low`, `medium`, or `high` in the current UI. |
| `output_format` | No | string | `png`, `jpeg`, or `webp` in the current UI. |
| `output_compression` | No | integer | `0`–`100`; meaningful for `jpeg`/`webp`. |
| `background` | No | string | `auto`, `transparent`, or `opaque` in the current UI. |
| `moderation` | No | string | `auto` or `low` in the current UI. |

Example:

```bash
IMAGE_MODEL=$(curl -s "$BASE/api/extra" \
  -H "Authorization: Bearer $API_KEY" | jq -r '.image.defaultModel')

curl "$BASE/api/extra/images/edits" \
  -H "Authorization: Bearer $API_KEY" \
  -F "image=@input.png" \
  -F "prompt=Remove the background and keep the subject unchanged." \
  -F "model=$IMAGE_MODEL" \
  -F "n=1" \
  -F "size=1024x1024" \
  -F "output_format=png"
```

There is currently no Hub API that discovers the full image-generation or
image-edit parameter schema. `/api/extra` discovers image model ids/defaults;
the configured Azure/OpenAI GPT-Image provider documentation is authoritative
for deployment-specific parameter support and limits.

## Azure AI Speech word-boundary timing

The standard Azure Speech route returns raw audio as before. Add
`include_word_boundaries: true` to opt into an SDK-backed JSON response that
contains base64 audio plus synthesis word-boundary events:

```bash
curl "$BASE/api/extra/azure-speech/speech" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "input": "你好，世界。",
    "voice": "zh-CN-XiaoxiaoNeural",
    "locale": "zh-CN",
    "output_format": "wav",
    "include_word_boundaries": true
  }'
```

`word_boundaries` contains `text`, `text_offset`, `word_length`,
`audio_offset_ms`, and `duration_ms`. Text offsets are UTF-16 code units into
the original input. This is synthesis timing metadata, not speech recognition.
The raw audio, rather than the JSON envelope, is stored in authorized TTS
history. See the [Azure AI Speech contract](spec/53-azure-ai-speech.md) for
details.

## Client integration notes

Most providers are forwarded natively; the Codex subscription also offers a
compatibility bridge from Chat Completions to Responses. Do not infer client
compatibility from `/api/v1/models` alone — check each model's
`supported_endpoints`.

| Client / model family | Base URL | Notes |
| --- | --- | --- |
| Claude Code / Anthropic SDK | `/api` for Claude Code, `/api/v1` for SDKs that append only `/messages` | Claude Code appends `/v1/messages` itself. Configure Opus with `ANTHROPIC_MODEL=opus` or `--model opus`. |
| Codex / GPT models | `/api/v1` | Prefer `wire_api = "responses"`; Codex models also accept `/chat/completions` through the bridge. |
| OpenCode / GPT chat models | `/api/v1` | Use `@ai-sdk/openai-compatible` with a chat-surface model such as `gpt-5.4`. |
| OpenCode / Opus | `/api/v1` | Use `@ai-sdk/anthropic` with `claude-opus-4.8` or `claude-sonnet-4.6`. |

Claude Code reads `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` from
`~/.claude/settings.json` (point the base URL at `https://<host>/api`).

### OpenCode examples

Install provider adapters from OpenCode's config directory:

```bash
cd ~/.config/opencode
npm install @ai-sdk/openai-compatible @ai-sdk/anthropic
```

GPT via the OpenAI Chat Completions surface:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "hub-gpt/gpt-5.4",
  "small_model": "hub-gpt/gpt-5.4",
  "provider": {
    "hub-gpt": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "ai-proxy-hub GPT",
      "options": { "baseURL": "https://api.your-domain.com/api/v1" },
      "models": {
        "gpt-5.4": {
          "name": "gpt-5.4",
          "tool_call": true,
          "reasoning": true,
          "limit": { "context": 400000, "output": 128000 }
        }
      }
    }
  }
}
```

Opus via the Anthropic Messages surface:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "hub-opus/claude-opus-4.8",
  "small_model": "hub-opus/claude-sonnet-4.6",
  "provider": {
    "hub-opus": {
      "npm": "@ai-sdk/anthropic",
      "name": "ai-proxy-hub Opus",
      "options": { "baseURL": "https://api.your-domain.com/api/v1" },
      "models": {
        "claude-opus-4.8": {
          "name": "claude-opus-4.8",
          "tool_call": true,
          "limit": { "context": 200000, "output": 64000 }
        }
      }
    }
  }
}
```

Credentials live in `~/.local/share/opencode/auth.json`:

```json
{
  "hub-gpt": { "type": "api", "key": "cpx_your_api_key_here" },
  "hub-opus": { "type": "api", "key": "cpx_your_api_key_here" }
}
```

OpenCode currently cannot use `gpt-5.5` directly against this service: its
OpenAI Responses adapter expects stable SSE `item_id` values, while the
upstream Responses stream emits encrypted ids that change per event. Codex is
the recommended direct client for `gpt-5.5`.
