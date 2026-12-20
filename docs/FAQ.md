# FAQ

## Claude Code opens the subscription picker even though ai-proxy-hub is configured

### Symptom

Claude Code still asks you to choose or buy a Claude subscription even after `~/.claude/settings.json` has been configured for ai-proxy-hub.

### Expected Claude Code config

Claude Code appends `/v1/messages` by itself, so the base URL must stop at `/api`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.your-domain.com/api",
    "ANTHROPIC_API_KEY": "cpx_your_api_key_here",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4-flash-0731",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4-flash-0731",
    "ANTHROPIC_CUSTOM_MODEL_OPTION": "qwen3.8-27b-nvfp4",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES": "effort,xhigh_effort"
  }
}
```

Do not set `ANTHROPIC_BASE_URL` to `https://api.your-domain.com/api/v1` for Claude Code. That makes Claude Code call `/api/v1/v1/messages`.

### Root cause

Claude Code stores a separate custom API-key approval state in:

```text
~/.claude.json
```

If the current key fingerprint is listed under `customApiKeyResponses.rejected`, Claude Code may keep falling back to the subscription/login flow even when `~/.claude/settings.json` is correct.

Example problematic state:

```json
{
  "customApiKeyResponses": {
    "approved": [],
    "rejected": ["<key-fingerprint>"]
  }
}
```

### What to do

1. Open `~/.claude.json`.
2. Move the current key fingerprint out of `customApiKeyResponses.rejected` and into `customApiKeyResponses.approved`.
3. If you are not sure which fingerprint is current, clear the `rejected` list and approve the custom API key the next time Claude Code prompts.

Save the file, then restart your terminal or shell session before starting Claude Code again.

### Verify

```sh
claude auth status --text
```

Expected output includes:

```text
API key: ANTHROPIC_API_KEY
Anthropic base URL: https://api.your-domain.com/api
```

Run a smoke test:

```sh
claude -p "Reply exactly: CLAUDE_SMOKE_OK" --max-turns 1 --output-format json
```

Expected result:

```json
{
  "subtype": "success",
  "result": "CLAUDE_SMOKE_OK"
}
```

If the smoke test succeeds, Claude Code is using ai-proxy-hub through the configured API key instead of the subscription flow.

---

## 中文：Claude Code 已配置 ai-proxy-hub，但仍打开订阅选择页

### 现象

即使已经为 ai-proxy-hub 配置了 `~/.claude/settings.json`，Claude Code 仍然要求选择或购买 Claude 订阅。

### 正确的 Claude Code 配置

Claude Code 会自己追加 `/v1/messages`，所以 base URL 必须停在 `/api`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.your-domain.com/api",
    "ANTHROPIC_API_KEY": "cpx_your_api_key_here",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4-flash-0731",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4-flash-0731",
    "ANTHROPIC_CUSTOM_MODEL_OPTION": "qwen3.8-27b-nvfp4",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES": "effort,xhigh_effort"
  }
}
```

不要把 Claude Code 的 `ANTHROPIC_BASE_URL` 设置成 `https://api.your-domain.com/api/v1`。这样会让 Claude Code 请求 `/api/v1/v1/messages`。

### 原因

Claude Code 会在下面这个文件里保存一份单独的自定义 API key 审批状态：

```text
~/.claude.json
```

如果当前 key 的 fingerprint 出现在 `customApiKeyResponses.rejected` 里，即使 `~/.claude/settings.json` 正确，Claude Code 也可能继续回退到订阅/登录流程。

有问题的状态示例：

```json
{
  "customApiKeyResponses": {
    "approved": [],
    "rejected": ["<key-fingerprint>"]
  }
}
```

### 怎么处理

1. 打开 `~/.claude.json`。
2. 把当前 key 的 fingerprint 从 `customApiKeyResponses.rejected` 移到 `customApiKeyResponses.approved`。
3. 如果不确定哪个 fingerprint 是当前 key，就清空 `rejected` 列表，并在 Claude Code 下次询问时批准自定义 API key。

保存文件，然后重启终端或 shell 会话，再启动 Claude Code。

### 验证

```sh
claude auth status --text
```

预期输出应包含：

```text
API key: ANTHROPIC_API_KEY
Anthropic base URL: https://api.your-domain.com/api
```

运行 smoke test：

```sh
claude -p "Reply exactly: CLAUDE_SMOKE_OK" --max-turns 1 --output-format json
```

预期结果：

```json
{
  "subtype": "success",
  "result": "CLAUDE_SMOKE_OK"
}
```

如果 smoke test 成功，说明 Claude Code 正在通过配置的 API key 使用 ai-proxy-hub，而不是走订阅流程。
