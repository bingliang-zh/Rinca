# Rinca

自托管 AI 代理中枢：一个带鉴权的 Docker 服务，统一接入多家模型提供商，
内置用户 Web 应用和管理面板，并可配对各设备上的 Gateway——通过
WebSocket 运行 [Pi](https://github.com/badlogic/pi-mono) 代理与本机
终端（TUI）。

> 中文版；latest English version: [README.md](README.md)。

## Chat 聊天（`/app/chat`）

- **用法**：打开 `/app/chat`，从授权模型目录选模型直接对话，流式输出。
- 渲染一键切换：**MD**（Markdown + 代码高亮 + **Mermaid 图直接画出来**）
  / **raw**（原文）。
- 图片直接显示在对话里——发送附件、模型返回图都能看到。
- 服务端联网搜索：部署接上 SearXNG 后，回答可引用实时网页结果。

## Fleet 多设备工作区（`/app/fleet`）

Fleet 是 Hub 的核心：把所有跑了 Gateway 的机器上的 Pi 会话收进同一个
工作台。

- **用法**：打开 `/app/fleet`，设备列表里点会话就开出一个工作分屏
  （pane）。
- **灵活布局**：pane 任意拖拽切分、调整比例，像终端多路复用器一样
  随手重组。
- **无限扩展**：pane 和工作区数量不设上限；每台装了 Gateway 的机器
  都并进同一个集群。
- **一个会话多开**：同一个 Pi 会话可同时开在多个 pane——左边看 TUI、
  右边看富文本。
- **Chat / TUI 双模式**：每个 pane 一键在富文本与 Pi 原生终端视图间
  切换，底层是同一个会话。
- **Chat 模式增强**：富文本视图显示图片、渲染 Mermaid 图；终端视图
  则忠实回放 ANSI 输出。
- **移动端优先**：一切从手机屏幕起步——堆叠卡片、触控手势选模型和
  答题、窄到 100px 也能用；桌面再展开成多分屏。
- **语音输入**：composer 内置麦克风，说完即发。
- **全端同步**：分屏布局事务化同步到服务端——手机上开的局面，回电脑
  前原样恢复，多端实时一致。
- **看板（Kanban）**：全部会话按待办/进行中/已完成纵览，卡片拖动换列、
  跨设备移动。

## 代理 API 与支持的提供商

- **用法**：Admin 建一个 `cpx_` API key，任何 OpenAI / Anthropic
  客户端指过来即用；提供商凭证只存服务端。

| 提供商 | 怎么接入 |
| --- | --- |
| GitHub Copilot | Admin 内 GitHub 设备 OAuth 登录（Claude Opus/Sonnet、GPT 等） |
| ChatGPT / Codex 订阅 | Admin 内设备码登录 OpenAI；原生 `/responses` + `/chat/completions` 兼容桥，Codex CLI 可直连 |
| Azure AI Foundry | Admin 配置连接（OpenAI 兼容部署，模型经上游校验） |
| DeepSeek | Admin 填官方 API key |
| 本地 / 自托管 LLM | 在本地模型旁边起一个 OpenAI 兼容服务（vLLM、llama.cpp server、SGLang 等），Admin 添加该端点即成为 self-host 提供商，模型目录自动发现 |

客户端：Claude Code（`ANTHROPIC_BASE_URL`）、Codex CLI、OpenCode、
任意 OpenAI / Anthropic SDK。详见 [API 参考](docs/API.md)。

## 图像与语音

- **GPT-Image**：图像生成 / 编辑（Azure key 留在服务端）。
- **语音合成（TTS）**：Azure OpenAI / Foundry 音色，App 内直接发声。
- **Azure AI Speech**：区域化引擎，SSML + 词级时间戳。
- **ComfyUI**：带鉴权工作区 + 共享模型库。

## 管理面板（`/admin`）

- **用法**：登录后管理 API 密钥、提供商、模型目录；查看按天、按 key
  的用量与成本图；查设备 Fleet 与硬件遥测（GPU、推理引擎监控）、
  部署前诊断。

## 设备 Gateway

- **用法**：每台机器一条 `curl` 命令安装用户服务，本机 Pi 即接入
  Fleet——实时会话流、硬件模式控制、可选看板定时任务。
  见 [hub-fleet-gateway/README.md](hub-fleet-gateway/README.md)。

## 快速开始（本地开发）

需要 **Node 22**（`nvm use`）和 **pnpm**；macOS 上安装钩子还会通过
Homebrew 自动装上 Buf 和 Go（Protobuf 契约用）。

```bash
pnpm install
pnpm dev        # 隔离调试栈：Hub :4100、Storybook :6006
```

打开 `http://127.0.0.1:4100/app/fleet`。调试数据只存在
`.runtime/debug/<hub-port>`；Ctrl+C 一键全停。贡献代码前先读
[`AGENTS.md`](AGENTS.md)——工具链与流程规范以它为准。

## 测试

```bash
pnpm test       # 日常编辑的快速门禁：lint + 编译检查 + 快速单测
pnpm test:all   # 全部套件，含 Docker、Go、浏览器、AI 评审
```

完整命令地图与前置条件见 [`docs/TESTING.md`](docs/TESTING.md)。

## 部署

单个 Docker Compose 服务，置于任意反向代理之后；生产拓扑额外有
preview 实例和基于不可变 release tag 的发布流程。

- [Docker 部署](docs/DOCKER.md) — 从 `.env` 到冒烟测试。
- [部署规范](deploy/SPEC.md) — 实例契约、发布流程 A/B、备份与回滚。
- [API 参考](docs/API.md) — 端点与客户端接入。
- [FAQ / 排障](docs/FAQ.md)。

## 升级已安装的 Rinca Engine

在 **Engine 所在机器**上以原安装用户运行。将 `https://hub.example` 替换为提供目标版本的可信 Hub 地址。不需要 `TOKEN`、管理员登录或重新注册。

Linux / macOS：

```bash
curl -fsSL https://hub.example/engine/enroll.sh | bash -s -- --check
curl -fsSL https://hub.example/engine/enroll.sh | bash -s -- --update
```

Windows（PowerShell）：

```powershell
$installer = [scriptblock]::Create((Invoke-RestMethod https://hub.example/engine/enroll.ps1))
& $installer --check
& $installer --update
```

`--check` 只比较发布包摘要。`--update` 在摘要不同时安装指定 Hub 的构建，**即使它更旧**。正在运行的 Engine 会短暂重启，所有配对的 Hub 会重新��接；已停止的 Engine 保持停止。配对和 `~/.rinca/engine/engine-services.json` 都会保留。首次安装请使用管理页面生成的注册命令。详见 [Engine 升级规范](docs/spec/61-device-compat.md#operator-triggered-engine-updates)。

## 许可证

Rinca 采用[源码公开的 PolyForm Noncommercial 1.0.0 + No Claude / Anthropic 附加条款](LICENSE)。
商业用途或附加条款排除的用途须另行取得书面授权；第三方组件沿用[各自许可证](THIRD_PARTY_NOTICES.md)。

## 接下来读什么

| 主题 | 入口 |
| --- | --- |
| 架构 | [Mermaid 架构图](docs/architecture/project-architecture.md) |
| 功能规格 | [docs/spec/00-overview.md](docs/spec/00-overview.md) |
| 工作约定 | [AGENTS.md](AGENTS.md) |
| 设备装 Gateway | [hub-fleet-gateway/README.md](hub-fleet-gateway/README.md) |
| Storybook / 视觉回归 | [mock/workspace/README.md](mock/workspace/README.md) |
