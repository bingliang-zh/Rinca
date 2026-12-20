# TODO_TASK — current App media work (2026-09-30)

Status: spec/TODO clarification. Implementation diffs are already present in
the shared worktree but remain unreviewed; no commit, push, Admin configuration,
or deployment is authorized by this update. The older stream-conv-prefill
investigation remains below for its historical context.

- [ ] Review and approve the proposed contracts in
  `docs/spec/47-client-history-cloud.md`,
  `docs/spec/54-tts-workspace-history.md`,
  `docs/spec/12-target-provider-routing.md`,
  `docs/spec/40-web-admin-clients.md`, and the media/pricing owner specs.
- [ ] Image: URL-backed `/app/image/history`; server-side small thumbnails
  without full-image list downloads; full resolution only for zoom/download/
  explicit reuse. Test direct links, back/forward, key isolation, and traffic.
- [ ] Image: change Resume to Reload / 重新加载; add a preview-only Clear
  action labeled **清空** (not **全部清空**) and New; make the preview compact,
  content-growing, and height-bounded.
- [ ] Azure Luna: publish only `azure/gpt-6-luna` in the provider catalog.
  Keep `gpt-6-luna-azure` only as a Codex catalog selector that resolves to
  Azure's canonical model; test scoped/unscoped routing and permissions.
- [ ] TTS: redesign the `/app/tts` Generate UI to follow `web/shared/DESIGN.md`
  and the Image page; redirect `/app/speech`; add `/app/tts/history`, responsive
  layout, conditional More parameters, a preview-only Clear action labeled
  **清空** (not **全部清空**) and New.
- [ ] TTS history: persist authorized per-key metadata/audio for both engines,
  with atomic writes, deletion, and Reload. History list must transfer no
  audio; request audio only for explicit Play or Download.
- [ ] Configure Azure AI Speech region/key through Admin → Extra settings →
  TTS after obtaining/verifying the correct resource and credentials. Never
  put UI-managed settings into `.env` or this task file.
- [ ] Discover the exact additional Azure image deployments and supported
  options before updating Admin image catalog; remove `gpt-image-2-1` from
  active lists/defaults, preserving historical request rows.
- [ ] Verify current Azure image-generation pricing from an authoritative
  source, update pricing rules/public display, and cover historical totals.
  Do not guess missing model IDs or prices.
- [ ] After implementation approval: add focused regression tests, run the
  relevant app/server checks and browser verification. Plan any Preview
  deployment separately under the repository release gate.

---

# TODO_TASK — stream-conv-prefill-triage

日期：2026-09-01
背景：VSCode + Claude Code 插件生产 524/900s-502 事故（见 `docs/incidents/2026-08-27-deepseek-502/README.md` §4/§5/§10.5/§11）。
根因：非流式 /api/v1/messages 无 SSE keepalive，CF/客户端计时器无物可重置；且极端大上下文 + effort=xhigh 把上游 vLLM 卡在多分钟 prefill。
范围：本分支只做下列 1、2。**客户端插件侧配置（claudeCode.environmentVariables）明确暂不做。**

---

## 任务 1：hub 侧"非流式 → 流式聚合"改造（可回滚实现 + 单测，不动生产）

目标：客户端仍发非流式（`stream:false`）请求时，hub 改为向上游发 `stream:true`，
同时立刻提交下游 `application/json` 响应并用 JSON-safe 空白（10s keepalive）
重置 CF/客户端计时器，攒完所有上游事件后聚合回**单个 JSON Message** 返回给客户端
（客户端容忍非 SSE 的合法 Message 响应，见 §10.1 "200 + 完整 JSON Message 被接受"）。

要点/现状锚点：
- `server/src/providerForwarder.ts`
  - L847 `const stream = !!body.stream;` — 目前原样透传，无强制转流式
  - L982 `upstream = await makeJsonRequest(...)` — 上游请求体即 `requestBody`（含 `stream` 字段）
  - L1005 `const shouldStream = stream && (upstream.statusCode ?? 502) < 400;` — 非流式时 `shouldStream=false`，走 L645 `readUpstreamBody` 读取整个 JSON 再返回
  - L1012/L1017 已有"客户端被许诺流式但上游报错 → 读完整 body → SSE error 帧"的同类逻辑可参考
  - `openClientSseStream`（L818 `streamForRoute`）已有 anthropic ping keepalive（`ANTHROPIC_SSE_PING_FRAME`）
- `server/src/sse.ts` — L8 `ANTHROPIC_SSE_PING_FRAME`，keepalive 在无数据帧时写 ping → 可复用
- `server/src/upstream.ts` — first-byte 预算默认 900s（`UPSTREAM_FIRST_BYTE_TIMEOUT_MS`），非流/流同预算
- 注意：`forceStream: true` 目前只存在于 codex bridge（`codexResponsesRequest`，openai-codex 路径），
  self-host Anthropic-messages 路径（deepseek-0731 走这条）没有强制转流式——本次改动补的是这条路径。
- 已统一：Codex 非流式 `/responses` 与 `/chat/completions` 也复用
  `openClientJsonStream`；Codex 原有 `forceStream` 和 Responses SSE 聚合逻辑保留，
  成功上游响应在状态确认后用 JSON-safe keepalive，HTTP 级 4xx/429 仍保留原状态。

改造设计（可回滚，走正常发布；不直接改生产 `.env`）：
1. 非流式（`stream=false`）且目标为 anthropic-messages / self-host 时，向上游 body 覆写 `stream=true`；
   下游使用 `openClientJsonStream` 的 JSON-safe whitespace keepalive，不能把
   `ANTHROPIC_SSE_PING_FRAME` 写入非流式 JSON。
2. 流式消费上游 SSE 事件，聚合 message_delta / content_block_delta → 攒成完整 Message JSON（含 usage）。
3. 对客户端：**逐步写字节**（flush 到 res），但不要写 SSE 帧结构，直接输出聚合的 JSON；
   或作为内部实现选项：输出 SSE 包一层 JSON Message（§10.1 已实测客户端接受完整 JSON Message 非 SSE 封装，优先走不封装）。
4. abort/client-close 时终止上游并记 `client_aborted`（复用现有通知链 `notifyAbort`）。
5. 兜底：上游首字节/空闲预算仍走 `upstream.ts`（900s 默认，与客户端 `API_TIMEOUT_MS` 对齐——但本任务不做客户端侧）。
6. 单测：`server/tests/` 加用例——非流式入、上游 mock 流式吐慢首 token + 心跳、断言客户端拿到单个完整 JSON 200、
   以及 CF 墙上不再有"无声等待"（mock 侧可见心跳帧持续）。参考 `server/tests/deepseek502.test.ts` 的 mock 上游注入模式。

验收：
- 本机直连 `/api/v1/messages` `stream:false` 的 4500 词长生成：假上游流式慢首 token 场景返回 200 + 完整 JSON，duration 超过客户端旧 600s 墙也能完成（无需客户端改动）。
- 单测 + preflight 回归探针全绿；进 main 走发布（不在 prod 直接改 env）。

---

## 任务 2：排查上游 vLLM（spark2 b12x `10.0.0.79:8888`）prefill 卡死 / OOM（✅ 已执行，2026-09-01，结论见下方 + incident README §13）

经 `ssh rebecca.remote` 跳板登录 `spark`/`spark2`。目标：
- 确认 deepseek-v4-flash-0731 所在 vLLM（b12x `10.0.0.79:8888`）早高峰 stuck-prefill / OOM 根因。
- 检查项：
  - `docker ps` / 容器启动时间、restarts（对照 2026-08-27 07:46Z 启动、restarts=0 基线）
  - `docker logs vllm-b12x`（首部 + 尾部，找 OOM / NCCL / CUDA OOM / EngineCore 崩溃 / prefill 卡住前的报错）
  - `nvidia-smi`（显存占用、GPU util、进程占用）；必要时 `nvidia-smi dmon -c N`
  - `dmesg`（OOM killer / GPU 相关）
  - `deploy/spark/monitor-vllm.sh`（若存在，看它采集什么、有没有预置循环）
  - 并发请求量 / 是否同一时刻多路 xhigh 大上下文挤爆 prefill batch 内存
- 输出：根因结论 + 建议修复（扩 batch/上下文管理/并发限流/重启窗口），文档追加到 incident README（§12 或新增小节，遵循只读线上、结论入码）。

### 任务 2 结论（已执行，2026-09-01 只读取证：ssh rebecca.remote 跳板 → spark/spark2；完整数据见 incident README §13）

一句话：上游 vLLM **没宕机、没 OOM、没重启**——是"接近打满 max_model_len（≈1M token）的非流式 prefill 独占引擎 ~11–12min + 排队挤压 + 解码慢速"，首 token 越过 hub 900s 首字节预算（也远超 CF/客户端 600s 墙）→ hub 900s-502 / CF 524。任务 1 的"非流式→流式聚合 + JSON-safe keepalive"正对症（900s 预算内能接到首 token），但 prefill>900s 仍会死，需配合 hub 侧上下文收敛/并发上限。

- **排除宕机/OOM/重启**：两机 `vllm-b12x`（`vllm-node-b12x-hybrid:20260810`）自 2026-08-28T02:50Z 运行、restarts=0、09-01 事故窗零 NCCL/崩溃日志；`sudo -n dmesg` grep oom/killed 两机均空；内存 118/121 GiB used、free 0–1 GiB、available 2–3 GiB（swap 空，vLLM 进程 ~106.5 GiB/node）。
- **根因（事故窗对齐 DB 07:22Z/07:39Z 两条 900s-502 stream=0）**：07:20:56–07:31:26 `Running:1`、gen=0.0 整段 ~10.5min、Waiting 0→1→2、KV 54%→60%（单请求即近满上下文）；07:31:36 才进解码且仅 0.1–1.8 tok/s（spec accepted 0.01–1.8）；第二条 07:39–07:47 gen=0.0 ~8min。prefill 平均 ~1631 tok/s → 630s≈1.03M token ≈ **打满 max_model_len=1048576**。vLLM 侧 07:32:06/07:32:16 已回 `POST /v1/messages 200`，只是晚于 hub 窗壁 → "引擎不死、只是过慢"。
- **次生（均在 08:20Z 之后，非事故窗主因）**：JIT `cute.compile` disk-cache-miss（vLLM 自注 latency spike）、xgrammar `Failed to advance FSM` 6 簇；窗内 0 次 preempt/evict/abort。
- **监控盲区**：`deploy/spark/monitor-vllm.sh` 从未部署（logs 目录空、无进程）→ 事故窗无 GPU 遥测，只剩 docker 日志 10s 粒度引擎 metrics。
- 修复方向：① 任务 1 流式聚合 + JSON-safe keepalive（主）；② hub 侧上下文收敛/并发上限（治本）；③ 部署 monitor-vllm.sh + 长 prefill/TTFT 告警（补遥测）；④ vLLM 侧收紧 `max_model_len` / `max_num_seqs` 取舍。

---

## 任务 1 A/B 验证（✅ 已执行，2026-09-01）

在 rebase 到 `origin/main=609fc89` 后，用同一条小请求对比：

- **A 基线**：`origin/main` 的 Hub，非流式下游原样等待上游 JSON。
- **B 候选**：本分支 `63b5fcf`，非流式下游先提交 JSON 响应，向上游发送 `stream:true`，聚合后返回一个完整 Message。
- **上游**：通过 `ssh spark2` 的本地端口转发访问 `spark2:8888` 的真实
  `deepseek-v4-flash-0731`；仅在本地临时 relay 缓冲 POST response body 12.5s，
  模拟“上游已回 headers、prefill 期间 body 无字节”，未修改 spark2/vLLM。
- **请求**：`stream:false`、`max_tokens:8`、消息为
  `Reply with exactly OK.`；两组均返回 `200 application/json` 和合法完整 Message。

| 指标 | A 基线 | B 候选 |
|---|---:|---:|
| Hub 下游 headers/首字节 | 13.16s / 13.16s | 0.263s / 0.264s |
| 心跳可见性 | 无 | 10.266s 收到 1 个空白字节 |
| 下游 body chunks | 1 | 3（`\n`、空白心跳、完整 JSON） |
| 总耗时 | 13.163s | 13.314s |
| JSON / Message | 合法 | 合法 |

这组延迟 relay A/B 各发 1 次请求；此前另做过 1 组无延迟 smoke，
合计 4 次 `max_tokens:8` 小请求。结论：候选实现把“无声等待”变成了已提交的 JSON 响应，首字节提前约
12.9s，聚合开销约 0.15s；全部验证请求均为小推理请求，
不涉及生产 Hub 配置或客户端插件配置。

Codex 非流式 Responses/Chat 路径随后接入同一 JSON-safe keepalive；新增回归覆盖
上游已提交 200 headers、随后 1s 无 SSE body 的场景。由于 keepalive 会先提交
200，之后才到达的 Codex SSE 终态错误按 JSON body 内联返回；上游 HTTP 级错误
仍在提交 keepalive 前透传原状态。

## 明确不做
- 客户端插件侧配置（`claudeCode.environmentVariables` 注入 `API_TIMEOUT_MS` / `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK`）——用户已明确暂不做，仅作为已知缓解手段记录在案。

## Remote Pi harness gateway — pending implementation

Target: home-device Pi runtime connects to the Hub via frp (like rebecca/spark),
using Hub's LLM inference and SearXNG search without any local search service.

- [ ] Add a SearXNG transparent proxy route in the Hub gateway:
  `router.all('/searxng/*', ...)` in the runtime-token auth zone (before
  `router.use(options.userAuth)`), forwarding to the internal SearXNG
  (`PI_SEARXNG_BASE_URL` or the bundled instance). The route authenticates by
  runtime token (not browser API key) so the home Pi's pi-web-access can set
  `SEARXNG_BASE_URL=https://<vps>/api/agent/harness/searxng` and hit SearXNG's
  standard JSON API through the Hub. No pi-web-access changes, no local SearXNG.
- [ ] Home device: frp tunnel for the gateway port (4318). Hub binding
  URL becomes `http://localhost:<frp-remote-port>`. Inference/model discovery
  goes directly to the Hub's public HTTPS (no frp needed in that direction).
- [ ] Home device runtime env:
  ```
  PI_HARNESS_ISOLATED=1 PI_HARNESS_OWNER_ID=<key-id> PI_HARNESS_TOKEN=<32+>
  PI_HARNESS_HUB_URL=https://<vps> PI_HARNESS_WORKSPACE=/path PI_HARNESS_DATA_DIR=/path
  SEARXNG_BASE_URL=https://<vps>/api/agent/harness/searxng
  ```
- [ ] Harness plugins on the home device: install `pi-goal-x`, `pi-subagents`,
  and `pi-web-access` individually via `pi install npm:<package>`.
  Use Pi's built-in MCP extension instead of installing an external MCP package.
