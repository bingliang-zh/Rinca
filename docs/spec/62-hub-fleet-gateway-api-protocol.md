# Hub Fleet Gateway API 与协议草案

**状态：设计草案；部分功能已实现，原生终端为实验性实现。** 角色、安全和生命周期要求以 [Hub Device Gateway spec](61-hub-device-gateway.md) 为准；本文提出供评审的通信接口和协议。注册术语与凭据模型以[统一设备注册 spec](63-unified-device-enrollment.md) 为准：设备侧改用 Hub 签发的一次性 enrollment token，不再提交 Hub API key；二进制更名为 `hub-fleet-gateway`。

```mermaid
sequenceDiagram
    participant G as Hub Fleet Gateway
    participant H as Hub
    participant P as 本地 Pi Agent
    participant M as 模型 Provider

    G->>H: 首次注册：enrollment token 或 auth-off
    H-->>G: device token
    G->>H: 使用 device token 发现可用协议
    G->>H: 建立经过认证的长连接
    H-->>G: 请求
    G-->>H: 响应与事件
    G->>P: Pi SDK 与本地 session 操作
    P-->>G: 响应与事件
    P->>M: 标准模型 API（独立连接）
    M-->>P: 模型响应
```

## 通用约定

下文路径均相对于配置的 Hub base URL；auth-on Hub 上注册完成后的设备面路径相对于 redeem 返回的 dial address（见[统一设备注册](63-unified-device-enrollment.md)），bootstrap 与重新注册路径仍相对于配置的 Hub URL。JSON 使用 UTF-8；接收方忽略不认识的可选字段。v1 使用整数和不透明字符串，不使用文件系统路径或进程 ID 作为公开身份。

允许在可信局域网使用 HTTP，仅限 auth-off（可信 LAN 部署）；安装器和 Gateway 不得仅因 HTTP 或 auth-off 而阻止连接。HTTP 明文传输 device token 和 session 内容，能够截获网络流量的人可能读取这些信息；auth-off 的首次注册不验证身份，能访问注册接口的人可能发起注册。auth-on Hub 必须托管 Headscale，注册完成后设备与 Hub 的全部流量只走 tailnet，普通网络仅承载注册 bootstrap（安装命令、脚本与二进制下载、admission、redeem 与重新注册），设备面请求走普通网络到达时返回 403 `tailnet_required`；tailnet 故障按离线退避处理，不得回退公网（见[统一设备注册](63-unified-device-enrollment.md)的网络模式绑定）。浏览器不得获取 device token；该凭据仅用于 Gateway 与 Hub 之间的认证。

## 注册与设备管理

- `POST /api/fleet/enroll`：首次连接前调用。Hub 开启认证时携带 Hub 在 Fleet UI 签发的一次性 enrollment token（24 小时、单次使用，见[统一设备注册](63-unified-device-enrollment.md)）；auth-off 时无需凭据。请求体示例：`{ "hostname": "riko", "platform": "macOS" }`；auth-on Hub 必须另带 `"tailnetAddress"`（设备的 per-Hub 内嵌 tailnet 节点经 admission key 加入后取得的 tailnet IPv4）。
  - 成功响应返回 `{ "device_token": "<opaque-secret>", "dial_url": "http://100.x.y.z:port" }`；`dial_url` 仅 auth-on Hub 返回，可同时提供 `dial_peer: { name, tag }`。Gateway 将其与 device token 一同按 Hub URL 持久化。注册完成后的全部设备请求（含 `transports`/`connect`/`revoke`/`unenroll`）按[统一设备注册](63-unified-device-enrollment.md)在该配对的 Tailnet 内解析目标。没有 `dial_peer` 时沿用已保存的 IP；配置的 Hub 公网 URL 自此仅作 bootstrap 与重新注册地址。携带 enrollment token 时此步骤仅暂存 device token 校验值；不携带 token 的可信 LAN 直连仍当场创建设备。Gateway 按 Hub URL 持久化凭据，**不保存 device ID，也不保存原始 enrollment token**。
  - 提供的 enrollment token 无效或过期时不得当作 auth-off 接受。`platform` 为 `macOS`、`Linux` 或 `Windows`；主机名只用作初始显示名，不是身份标识。
  - `POST /api/fleet/enroll/tailnet-key`（Bearer enrollment token）：tailnet admission（63）。auth-on Hub 必提供，返回 `{ "login_url": "...", "key": "<single-use PreAuthKey>" }` ——单次使用、有效期 ≤10 分钟、在服务端携带该注册行的 per-owner tag（`tag:fleet-<hash>`），设备不得声明或更改 tag；key 密封给 enrollment token 的持有者，回复丢失时重取重放同一 key（已加入未注册或 key 过期时回收旧节点后重发）。auth-off Hub 运行零 tailnet，该路由返回 404，Gateway 不创建任何 tailnet 节点。注册时 Hub 校验带期望 tag 的节点确实拥有 `tailnetAddress`，否则以 `tailnet_registration_unverified`（409）拒绝且不消费 token。tailnet 成员身份是 Gateway 内嵌的 per-Hub 节点（独立状态目录与节点身份）：不依赖、不触碰主机上的 Tailscale 客户端，多个 Hub 配对即多个同时存活的独立身份。
- `POST /api/fleet/device/confirm-enrollment`：携带暂存的 device token（Bearer），请求体为 `{ "hostname": "riko", "platform": "macOS", "protocol_version": 1 }`。Gateway 先私下写盘暂存凭据，再通过设备面的拨号地址确认。Hub 原子地消费 enrollment token、创建设备并激活 device token；204 确认成功，对仍启用的同一凭据可重试。版本不匹配返回 409 `protocol_version_mismatch`。未确认前 enrollment token 仍可重新 bootstrap，暂存凭据不可登录其他设备面端点。
- Hub 侧经过用户认证的设备 API：
  - `GET /api/fleet/devices`：列出用户有权访问的设备。
  - `PATCH /api/fleet/devices/{device_id}`：使用 `{ "name": "..." }` 修改显示名。
  - `DELETE /api/fleet/devices/{device_id}`：删除设备、撤销 token 并关闭当前连接；保留 workspace layout。之后重新注册会创建新设备。
- Device-facing endpoints are scoped under `/api/fleet/device` and require a device token; the remaining Fleet management and workspace endpoints use API key authentication (or trusted-LAN mode). WebSocket upgrades authenticate separately from Express middleware. Legacy device endpoints are not retained.
- `POST /api/fleet/device/revoke`：使用 device token 作为 Bearer 凭据，撤销该 token 并关闭关联连接，但保留设备记录。
- `POST /api/fleet/device/unenroll`：使用 device token 删除设备记录、关闭连接，保留 Fleet 布局，成功返回 204。Gateway 在卸载时通过 `unenroll` 请求 Hub 清理；503 `device_removal_pending` 表示 Hub 已排队，其他失败（含 401）不代表节点已移除。远端结果不阻止本地卸载。

下文的设备端接口使用 `Authorization: Bearer <device_token>`，与用户 API key 和 Pi provider 凭据分开。无效或已撤销的 token 返回 401；Hub 也可以在活动连接上以 close 1008 `Unauthorized` 传达同一结论（确认式删除设备后，节点可能先于下一次 HTTP 拨号被移除）。Hub 连接本身健康时的 401 或该权威 close 是凭据的失效信号（区别于 DNS/TLS/网络/超时等瞬时故障和 Hub 正常重启挂断）：设备端据此清除该 Hub 的本地 device token、停止拨号并记录一条重新注册提示（63）；瞬时故障仍按既定斐波那契策略无限重试。日志不得包含 token、URL、模型提示词或 session 内容；认证失败只记录不含敏感信息的错误。

### 设备管理实现契约

设备按注册行记录的 owner API key ID 隔离，同一用户的不同 key 也不可互相访问；auth-on Hub 上同一 owner key 的设备还以服务端指派的 `tag:fleet-<hash>` 在 tailnet 层隔离（63），fleet 与 engine 设备共存于同一 tailnet、仅靠 tag 分区。auth-off 运行零 tailnet，使用现有 trusted-LAN 共享身份。设备 token 使用 32 字节密码学安全随机数和 base64url 编码，仅保存 SHA-256 校验值，由 Hub 在注册时生成。后续请求只使用 device token，Gateway 不保存或提交注册用的 enrollment token；这不意味着权限独立于所属 key：Hub 仍检查该 key 存在且启用，禁用或删除后拒绝设备认证。删除 key 时清理其设备、token、Fleet workspace、布局及相关状态，不影响其他 key；删除设备只清理该设备并保留布局。连接层实现后，撤销、删除设备或删除 key 时关闭相关连接。

设备列表返回 `{ "devices": [{ "id", "name", "platform" }] }`；注册时的 hostname、改名的 name 为去除首尾空白后的非空字符串，最多 128 个字符，platform 为指定枚举。无效输入返回 400，跨 key 或不存在的设备返回 404；改名返回更新后的设备，删除和撤销返回 204。撤销只使 token 失效，保留设备记录。token 生成及校验均不得写入日志。

### 设备凭据认证边界

注册后，发现和两种传输共享设备 token 认证：仅接受 32 字节 base64url token，查询其 SHA-256 校验值并返回设备 ID 和所属 key ID；无效、已撤销或所属 key 被禁用或删除时认证失败。trusted-LAN 设备只在该模式启用时可认证。不得记录或暴露 token，且禁止使用 Hub API key 代替设备 token。

Fleet HTTP 和连接端点遵循服务端统一路径约定。

## 传输协议发现与连接

`GET /api/fleet/device/transports` 使用 device token 认证，返回 `{ "protocol_version": 1, "transports": ["websocket"] }`。Hub 不提供独立的设备 UDP/QUIC 监听器，发现响应不声明其他设备传输。协议版本不匹配时明确失败，不尝试更换协议。

Gateway 使用公开标准协议库协商和切换：

- 设备传输只有 **WebSocket over TCP**。Gateway 为 Go 程序，使用其标准库原生支持，不依赖宿主 Node 运行时。
- 每个 Hub 可显式声明 `protocol: websocket`；配置为其他（包括已移除的 `quic`）或连接失败时本次失败，**不自动回退**到其他传输。
- 下次连接按当前配置重新协商；各 Hub 的重连相互独立。
- 认证失败或协议版本不兼容不构成降级理由。

- **WebSocket**：`GET /api/fleet/device/connect` 使用标准 RFC 6455 WebSocket upgrade、Bearer device token，不使用自定义 WebSocket 子协议；根据 URL 使用 TCP 或 TLS。
Hub 在完成 device token 认证后才接受该传输，并将连接绑定到设备记录。同一设备的新连接替换旧连接；失效的旧连接不得继续将设备标记为在线。应用消息上限为 1 MiB。标准 WebSocket 每 30 秒 ping，下一周期未收到 pong 则关闭。Gateway 对 Hub 连接每 10 秒发送 WebSocket ping，下一周期仍未收到 pong 即视为链路已静默失效（代理/NAT 丢弃而无 TCP 复位），强制断开并重连，避免本地 socket 长期保持 OPEN 的僵尸连接。撤销 token、删除设备或禁用/删除所属 key 时关闭现有连接。

## 消息封装

双方发送 JSON 对象。`v` 为 `1`；`id` 是不透明的请求关联 ID，在同一连接的未完成请求中唯一；`op` 是带命名空间的操作名。

```json
{"v":1,"type":"request","id":"r1","op":"sessions.list","params":{}}
{"v":1,"type":"response","id":"r1","ok":true,"result":{"sessions":[]}}
{"v":1,"type":"response","id":"r2","ok":false,"error":{"code":"not_found","message":"Session not found"}}
```

对格式错误或不支持的请求，在可能时返回大小受限的结构化错误。错误码包括 `invalid_request`、`unsupported`、`not_found`、`unavailable`、`conflict` 和 `internal`；错误中不得暴露 token 或路径。响应可以乱序，通过 `id` 匹配请求。

请求发出后连接断开，其结果为未知：不得自动重发修改操作；应刷新状态，仍无法确认时报告结果未知。`id` 不是幂等键，不保证恰好执行一次。

## Engine hardware frames (spec 63)

The same connection surface serves both device kinds; the Hub dispatches by
the authenticated device row. Fleet devices speak the Pi ops above. Engine
devices (running `hub-engine-daemon`) additionally answer Hub requests whose
bodies are the existing `hub.hardware.*` proto messages in Connect unary JSON:

```json
{"v":1,"type":"event","op":"engine.capabilities","monitor":true,"control":false}
{"v":1,"type":"request","id":"h1","op":"hardware.get_snapshot","params":{}}
{"v":1,"type":"request","id":"h2","op":"hardware.set_service","params":{"service":{"id":"tensorfold","action":"start"}}}
{"v":1,"type":"response","id":"h1","ok":true,"result":{"snapshot":{"version":1,"sampledAt":"1760000000000","host":{"bootId":"…"},"cpu":{"logicalCores":8},"memory":{"architecture":"MEMORY_ARCHITECTURE_HOST_ONLY"}}}}
{"v":1,"type":"response","id":"h3","ok":false,"error":{"code":"surface_unavailable"}}
```

- A daemon announces `engine.capabilities` once per connection; `monitor` and
  `control` say which local surfaces exist. Control requests additionally
  require the per-device `control_enabled` scope bit on the Hub side (63).
- Request `params` and `result` carry the `GetSnapshotRequest/Response`,
  `GetStatusRequest/Response`, and `SetModeRequest/Response` JSON bodies
  byte-for-byte; both endpoints validate against the shared protovalidate
  contract. Frame size stays within the shared 1 MiB budget.
- Error codes on this plane: `unsupported_op`, `surface_unavailable`,
  `device_error` (fallback when the daemon's Connect error code is unsafe),
  `contract_violation`, `proxy_error`. When the device refuses a control
  request, the frame relays the Connect code together with the safe business
  detail (`aborted` + `operation_pending`) so the Hub restores the HTTP
  semantics the dial-in path produced; an unsafe message never rides the
  frame. The Hub records a failed snapshot as an unavailable attempt and never
  stores a contract-invalid body.
- The Hub never dials into an engine device for these surfaces; the device's
  `:8192` listener serves the data plane only.

## Fleet browser transport

```mermaid
flowchart LR
  fleet[One Fleet tab] <-->|One multiplexed WebSocket| hub[Hub]
  fleet <-->|Short authenticated HTTP reads and saves| hub
  hub <-->|Existing device transport| gateway[Device Gateway]
  gateway <--> pi[Pi sessions]
```

- On the same origin, `POST /api/fleet/browser/ticket` uses normal Fleet
  authentication and returns a non-cacheable, single-use ticket valid for 30
  seconds. The browser presents `fleet.v1` and `ticket.<ticket>` as WebSocket
  subprotocol offers at `GET /api/fleet/browser/connect`; only `fleet.v1` is
  selected. Hub binds the ticket to the issuing origin and API-key owner,
  checks that the owner is still authorized, and rejects reuse. The API key
  is not part of the upgrade URL or protocol. Disable or delete the owner to
  disconnect its active sockets. Trusted LAN uses the existing shared owner.
- A tab retains one socket while Fleet has consumers. Workspace and pane
  switches change logical subscriptions, not the connection. The versioned
  subprotocol carries JSON frames: `{type:"subscribe", id, topic}` and
  `{type:"unsubscribe", id}` from the browser; `{type:"ready", id}`,
  `{type:"event", id, event}`, and `{type:"end", id, status, code}` from Hub.
  Topic `kind` is `workspaces`, `devices`, `layout` (`workspace`), `sessions`
  (`device`), `session` (`device`, `session`, `mode` of `chat` or `terminal`),
  or [`replies`](#reply-completion).
  Terminal topics may include `cursor` and `terminalStream`. Hub checks
  workspace and device ownership for each subscription, and keeps ownership
  on all notifications. `ready` is the read baseline for list and layout
  topics; their `changed` events invalidate, not replace, HTTP snapshots.
- `session` topics attach to the existing Gateway subscription. Hub never
  batches Chat UI projections. Chat fetches a fresh session snapshot after
  `ready` and rejects stale work from an earlier attachment. TUI resumes at
  the last applied cursor and stream, and accepts Gateway's reset if either
  cannot be replayed. Gateway emits an ordered replay-complete terminal event
  after the initial replay, even when there is no output. The pane remains
  covered and rejects input until this marker and all preceding output have
  been applied. Gateways must support this marker for terminal recovery.
  Terminal events include `seq`; the browser sends
  `{type:"ack", id, seq}` after applying each event. Hub bounds queued and
  unacknowledged output per terminal and across the socket, schedules terminal
  output fairly, and leaves send capacity for Chat and control frames. When a
  terminal falls behind, Hub ends only that logical stream so it can resume.
- Pi turn interruption, UI enable/reply, and terminal input/resize use
  `{type:"request", id, op, device, session, params}` with ops `session.abort`,
  `ui.enable`, `ui.respond`, `terminal.input`, and `terminal.resize`. Hub replies `{type:"result", id,
  ok, result}` or `{type:"result", id, ok:false, status, code}`. These actions
  require a ready matching subscription on the current device connection.
  Hub bounds in-flight actions and rate limits requests. Snapshots, paging,
  prompts, session creation, and workspace storage remain short HTTP calls.
- The native Fleet Gateway also probes each established device socket with a
  standard WebSocket Ping every 10 seconds. If its matching Pong has not arrived
  within 15 seconds, close only that socket and allow the normal reconnect loop
  to rediscover transports. This bounds silent stalls even when the Hub's close
  cannot reach the Gateway. No change to pairing, public fallback or Pi lifetime.
- One browser scheduler reconnects the socket and reattaches active topics.
  Socket retries use bounded backoff; transport availability changes do not
  advance an already scheduled retry. The pending socket retry deadline is
  observable without changing the schedule. A topic failure (for example
  Gateway loss) retries independently with bounded backoff on the existing
  socket. A confirmed `not_forwarded` must not be confused with
  `outcome_unknown` after sending and losing the result. The browser does not
  replay writes or keystrokes. Keep an unsent draft; a prompt with an unknown
  outcome gets an explicit warning, not an automatic retry, and its text stays
  in the composer so the user can check the session and retry it themselves —
  only a confirmed send clears the draft. After a Chat topic
  reconnects, retain the reconnecting state until a fresh session snapshot has
  completed without a newer change notification during that read; discard
  results from reads started before disconnection.

### Gateway revision reporting

每个 Gateway 维护一个发布布局摘要（gateway revision，算法标识 `sha256-layout-v1`）：对 Hub 发布并安装的同一组清单成员——Gateway 发布清单列出的全部成员：各平台 Gateway Go 二进制、Node Pi worker sidecar 程序文件与安装器/启动器脚本（`connect.sh`、`connect.ps1`）——按归档内路径排序，计算 `SHA-256(name) || ':' || SHA-256(content)` 的拼接再整体 SHA-256。任一成员缺失时摘要为 `null`。摘要描述整个发布布局，与 Pi 安装无关；Hub 对其自行服务的同一布局计算最新摘要（即 manifest 中的 `revision`），两边使用相同算法与同一清单，因此 Hub 判定的“可升级”与设备实际安装的文件集不会不一致。摘要算法版本随 manifest 的 `algorithm` 字段发布。

Gateway 在每次传输连接建立后立即向每个 Hub 发送 `{"v":1,"type":"event","op":"gateway.revision","revision":"<64位十六进制>|null"}`。Hub 校验格式后在内存中记录该设备的当前摘要并触发 `devices` 失效通知；摘要不落库，随连接生命周期失效。`GET /api/fleet/devices` 对每个设备附加 `gatewayUpgradable`：仅当设备在线、Hub 能计算出最新摘要、且设备摘要与最新摘要不同（含从未上报的旧版 Gateway）时为 `true`；离线设备不标记。前端在设备卡片上展示“可更新”标记（提示布局不一致，非必有新版本；字段名仍为 gatewayUpgradable），点击后复用连接弹框给出升级命令（见 spec 64）。

### Reply completion

The native Gateway worker emits a live `reply.completed` device event at Pi `agent_end` only when the last message is a normally stopped assistant reply with non-blank text. Tool iterations, aborts, errors, and restored history do not emit it. The device envelope carries `session` and a unique `completionId`; no transcript content is sent. Hub stamps the authenticated `device` and forwards `{type: 'reply.completed', device, session, completionId}` to the owner-scoped Fleet browser topic `{kind: 'replies'}`. The event is best-effort and is not stored or replayed after reconnect.

## Session 操作

Hub 发出请求，Gateway 以 Pi 为数据来源响应。列出 session 不受默认工作目录限制。Gateway 按需启动 Pi SDK 进程，多个 Hub 对同一 session 复用 Gateway 管理的同一个进程。

Gateway resolves the user's `pi` executable from the service PATH and loads
the SDK from that same installation. It neither installs nor falls back to a
private Pi package under the Gateway directory. The installer retains an
existing Pi and, when absent, installs Pi using the user's normal global npm
prefix. A missing, unrecognized or incompatible installation makes Pi
operations unavailable; it does not silently select a different copy.
Compatibility is determined by the required SDK capabilities rather than a
package-version gate; the service must be restarted after changing the Pi
installation.
The App development server also proxies the installer, Gateway downloads,
Fleet HTTP endpoints and WebSocket upgrades to Hub so that its own origin can
be used for local installation.

| 操作 | 参数 | 结果与行为 |
| --- | --- | --- |
| `sessions.list` | 可选的不透明游标和数量上限 | 返回 Pi session 摘要（`id`、可选 `name`、创建/修改时间、消息数、可选 `boardStatus`）和下一页游标；不得返回本地路径或消息内容；Hub 不另存 session 副本 |

`boardStatus` is a device-local Kanban projection (`idle`, `running`, `completed`),
not a persisted Pi status. An optional classifier atomically writes
`<Pi sessions>/.fleet-kanban.json` (`version: 1`, `sessions` keyed by session ID,
with `status`; `completed` has `mtimeMs` and `size`, and `running` has
`expiresAt` in epoch ms). Gateway publishes `sessions.changed` when this snapshot
is replaced. A completion applies only to the matching session file revision;
a running observation expires. The field is omitted for absent or invalid entries.
The snapshot contains no paths, excerpts, or classifier cache keys.
| `sessions.create` | 无 | 使用配置的工作目录启动 Pi 并返回临时引用；写入首条对话后才成为持久化 session |
| `sessions.delete` | `session` | 按 Pi 的删除方式先尝试移入废纸篓、失败时删除 session 文件；不停止正在使用该 session 的 Pi 进程 |
| `session.subscribe` | `session` | 以无事件间隙的方式建立订阅，返回状态快照和游标 |
| `session.unsubscribe` | `subscription` | 停止向该订阅者投递，不停止 Pi 进程 |
| `session.abort` | `session` | 从已就绪的 Chat 订阅请求中断当前 Pi 回合；空闲时不操作，不关闭会话、不发送终端按键，也不切换 UI 所有权 |
| `session.terminal_read` / `session.terminal_input` / `session.terminal_resize` | `session`、游标或终端输入与尺寸 | 读取和操作同一 Pi SDK 会话的原生终端 |
| `session.subscribe` / `session.unsubscribe` | `session`、订阅标识、流类型和可选终端游标 | 建立或释放会话事件订阅 |

`DELETE /api/fleet/devices/{device_id}/sessions/{session}` returns 204,
requires ownership of the device, and addresses a
persisted session by its Pi session ID, never a client-supplied file path. A
missing session returns 404; a conflicting mutation or deletion while the
Gateway session is generating returns 409. A transport failure without a
confirmed outcome requires refreshing before retrying. The Gateway publishes
an updated session list after a successful deletion and terminates active
subscriptions to a deleted session with a session-not-found result.

Delete resolves a unique regular session file from Pi's catalog and waits for
any Gateway-owned worker for that session to exit. Like Pi's session picker, it
tries the system `trash` command and falls back to unlinking only that file. It
never deletes a working directory, and does not stop Pi processes started in
independent terminals. Presence is best-effort, not a lock.

## 事件流与恢复

`session.subscribe` 成功后返回 `{subscription, snapshot, cursor}`。订阅事件的结构为 `{v:1,type:"event",op:"session.event",subscription,"event":<Pi event>}`（Hub 的设备传输按 `op` 分发；缺少 `op` 的帧会被丢弃）。游标是不透明的，并在该订阅内有序。

Gateway 建立快照与事件的边界，在订阅响应发出之前缓冲边界之后的事件，不能漏掉两者之间的更新。缓冲区必须有上限；无法保证连续性时终止订阅并要求重新获取快照。

连接断开后，Hub 丢弃旧订阅游标并重新订阅，不假定可以跨连接重放事件。Gateway 将同一 Pi 的事件分发给每个已订阅的 Hub，不创建另一套 Pi session。Hub 将状态转发给客户端，并从自身数据库恢复 workspace 和 layout。

## 版本与实现注意事项

握手时需要声明能力和支持的 Pi 版本范围。冻结 v1 之前，需验证具体 schema、Pi SDK 兼容性和分帧方式。安装器路径和 Hub Pi provider extension 的分发方式独立于设备控制协议。不得通过该协议代理推理，也不得将其作为 Hub 标准模型 API 的替代品。

参考资料：[Pi RPC 命令](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md)。

### Preparing a session

`POST /api/fleet/devices/{id}/sessions` checks device ownership and requests
`sessions.create`. The Hub allows 45 seconds for creation, as for subscription,
so Pi's 30-second cold start can finish before the RPC expires. Gateway starts
Pi in the configured working directory and
returns `{id, status: "temporary"}`. The process is a temporary session until
Pi writes its first conversation to disk; it is excluded from `sessions.list`
and does not trigger `sessions.changed` on preparation. Gateway retains the
process until closed or Gateway shutdown. `session.prompt` accepts a session
ID and message. For ordinary input, Gateway waits for Pi to start the turn,
accept the message into its queue, or handle it through an input hook; it does
not wait for a reply. It returns `disposition` of `accepted`, `queued`, or
`handled`, respectively. A preflight rejection is an error, not an accepted
send. Delivery semantics are owned by spec 61. The Gateway watches Pi's
session directory for filesystem
events and publishes `sessions.changed` for persisted session changes. Fleet
subscribes to the device notification and reloads the list. A failed prompt does not establish persistence
unless Pi actually wrote the session. `session.close` stops a temporary process;
it refuses a session that has already persisted. The chat view reads the managed process snapshot while it remains available. Gateway restart loses temporary
sessions. An interrupted creation or prompt has an unknown outcome: refresh
state before retrying, never replay automatically.

Temporary processes are owned and collected by Gateway. Every browser-page
session reference has an opaque random ID and renews it on the latest snapshot
request; Gateway counts unexpired references separately for each Hub
connection. Switching a pane away from chat releases its reference even when
the hidden component remains mounted. Leases expire after five minutes without renewal, covering lost
connections and browser exits. Releasing a page reference is best effort; an
unacknowledged release is recovered by expiry. A new temporary session starts
with no references and a two-minute grace period, so a lost create response
cannot strand a process. Once no leases remain, Gateway waits two minutes and
then checks Pi state and the session file again before stopping it. Active
operations, streaming, filesystem errors or a newly acquired reference defer
collection. Persisted sessions are never collected by this mechanism. A
Gateway restart still stops its managed Pi processes. Temporary references are
not durable across Gateway restart.

### Pi session listing

`GET /api/fleet/devices/{id}/sessions?cursor=...&limit=...` requires Fleet
user authentication and only accesses devices owned by that identity. It
forwards `sessions.list` to the active device Gateway. The Gateway uses Pi's
published `SessionManager.listAll()` API to enumerate local sessions, then
returns bounded pages with a cursor. Pagination describes the list at load time; subsequent changes are reported separately. Responses contain only the
session ID, optional name, timestamps, and message count; local paths and
message content remain on the device. The Hub does not persist session data.
Offline, timeout, and Pi errors return a bounded error.

The Gateway periodically compares Pi's persisted session IDs and sends
`{"v":1,"type":"event","op":"sessions.changed"}` to each connected Hub when
new sessions appear. The event carries no session data; Hub forwards an
invalidation to authenticated subscribers of
`GET /api/fleet/devices/{id}/sessions/events`. Clients reload the list on an
event and on reconnect. Monitoring failures do not imply an empty list, and a
reconnected Hub reloads rather than relying on event replay.

### Reading a Pi session

`GET /api/fleet/devices/{id}/sessions/{session}` checks device ownership and
requests `session.snapshot`. Gateway reuses an existing managed Pi process or
finds the persisted ID through Pi's session list and starts Pi in that session's
working directory with its session file. Concurrent opens of the same ID share
one startup. The response contains the session ID, name, streaming state,
temporary status and a page of messages, but no device-local path. When
available, it includes the current `model` and Pi's effective `thinkingLevel`.
`off` is a known level; an omitted `thinkingLevel` means unknown. The latest
page is returned first with an approximately 128 KiB frame budget. The Go
Gateway asks the Pi worker for byte-budgeted transcript windows (never a full
transcript), preserving absolute message indices, timestamps, and older-history
cursors across window boundaries. An opaque `before`
cursor requests older content with a 700 KiB message budget.
Pages currently contain user and assistant text; tool results and non-text
content are not exposed by this view. Responses stay below the 1 MiB transport
limit, including for a single oversized message. A cursor that addresses a
transcript the session rebuilt under the reader (after a compaction or a tree
rewind) is rejected as an invalid cursor; the Hub surfaces that as HTTP 400.
Fleet loads an older page on upward scroll and preserves the viewport. It
keeps a held cursor across refreshes only while its loaded window still
overlaps the fresh page, heals a rejected cursor by refetching the
authoritative page, and bounds reconnect gap fills to eight older pages.
The latest snapshot carries `pi.sessionVersion` from the active Pi session
header, when available. This is a session format version, not an installed Pi
release number. It also includes discoverable skills, prompt templates and
extension commands, plus bounded diagnostics from the actual managed process.
When the managed Pi reports queued messages that have not yet been delivered,
the snapshot carries a `queued` object with `steering` and
`followUp` arrays of the pending texts in delivery order. The field is absent
when Pi does not report queues (older workers) or nothing is pending; queued
messages do not appear in `messages` until Pi consumes them.
Assistant replies carry the model and thinking level recorded on each message,
not the session's current selection. A completed reply can include an `e2eMs`
estimate from the corresponding user message timestamp through the final model
response, including intervening tool activity. Omit the estimate when the
necessary timestamps or duration are missing. Diagnostics are sanitized for credentials and local
paths; assistant errors are visible in the transcript. Gateway registers the
Pi event listener before startup and retains a bounded set of extension errors
and notifications. Session change events refresh these details. Fleet presents
runtime information as an info message, visually distinct from user and
assistant messages.

### Pi session image previews

Rich Chat previews raster images returned as completed Pi message content, including
images returned by the `read` tool for a file on the device. It does not resolve
local paths from message text, expose a device directory or port, or add an image
upload path. TUI behavior is unchanged.

Snapshot message pages advertise only image references (`images: [{ id }]`), not
image bytes. References identify an image block on the current session branch,
are bound to its content, and can become unavailable if the session or branch
changes. The worker advertises up to eight PNG, JPEG, GIF or WebP blocks per
message, each at most 8 MiB; partial tool updates do not advertise images.

The device owner's existing API-key authentication (or trusted-LAN mode) protects
`GET /api/fleet/devices/:id/sessions/:session/images/:image`. The Hub fetches bounded
chunks via `session.image` on the existing device connection; neither the HTTP
request nor device operation accepts a file path. The Gateway serves image bytes
from the requested Pi session only. The HTTP response is a non-cacheable raster
image, never HTML or SVG. Rich Chat loads previews when visible and offers a retry
if an image is unavailable.

### Pi interactive commands

Chat handles scrolling, editing, and slash completion in the browser.
Completion uses the command catalog discovered from the selected Pi session
and omits hidden commands. On both new and resumed sessions, the managed
worker supplies the built-ins of its own installed Pi package at startup.
Fleet merges these with discovered extensions, prompts and skills, preserving
built-in precedence. If Pi does not expose a catalog, keep the session usable
and report the catalog-unavailable diagnostic rather than inventing commands.
Pi owns command execution, selection rules, and extension side effects.
Fleet sends commands and their arguments to Pi, including commands unknown
to Hub, and renders the returned interaction data. It retains local scroll
and drafts while results load.
Chat places command choices and Pi prompts in a bounded panel directly above
the composer. The transcript remains visible and independently scrollable.
No Pi prompt panel adds a text field or Submit or Cancel buttons, regardless
of the command. Use the offered options or Enter to confirm and Escape to
dismiss. The regular Chat composer is unchanged.

`/model` uses Pi's native selector, including model catalog refresh, the
active model scope, and saving a default model. Fleet does not derive a
second picker from the cached model list. Typing with the panel focused
updates the query shown on Pi's prompt line. Enter applies a changed query
or selects the highlighted model, and Escape closes the selector. Upstream
status, including an empty catalog, appears in the same panel.

The browser may implement its own TUI presentation; pixel-level parity with Pi
is not required. Standard extension dialogs use structured prompts with opaque
IDs. Selection and confirmation navigation are local; only the final choice or
cancellation is sent to the owning Gateway. Standard text input and editor
prompts direct users to the pane's TUI mode for entry. The Gateway validates
each response against its pending prompt, accepts it once, and cancels pending
prompts when the Pi runtime stops.

Gateway can present the focused Pi component through the same session UI
snapshot when an extension or built-in command does not declare a standard
prompt. Text is taken from that component's render interface, with terminal
control sequences removed. The browser owns layout, scrolling, model search
editing, and any options the adapter can enumerate. Other interaction uses
the original component's keyboard shortcuts on the same Pi process. A stale
component ID cannot address a newly focused component. Authentication requiring
text entry directs users to TUI mode rather than adding a Chat form. Existing
extension packages need no changes. Custom
components whose own code determines navigation or needs current device data
may wait for the Gateway. The Pi worker pushes each changed, bounded UI projection through Gateway and
Hub to subscribed Chat clients immediately, without a fixed batching delay or
a separate session snapshot request for each UI update. Chat renders that
projection using its own components. Reconnection obtains a fresh snapshot;
an older in-flight snapshot must not overwrite a newer pushed UI state. Other
session changes also initiate snapshot refresh without a fixed delay, with at
most one refresh in flight. The browser keeps content visible and scrollable.
While a model component processes a navigation key, further arrow, Enter and Escape keys are
queued in order for the next authoritative component state instead of being
dropped; navigation does not show a waiting indicator. Other pending actions
show one floating waiting status that does not change the prompt layout.
A failed or stale response clears queued navigation rather than replaying it. Mouse hit targets and terminal styling are
not part of the initial component representation.

### Native TUI mode

Fleet's TUI view attaches a browser terminal emulator to the same Pi worker
used by Chat. The Gateway sends terminal text and control sequences, and the
browser forwards terminal input and pane dimensions. Worker output may pass
through a pseudo-terminal layer that re-synthesizes control sequences (the
Gateway's worker process launch and PTY contract in spec 61), so terminal
recovery uses the protocol's cursors and replay markers rather than exact
byte equivalence. Pi owns editing,
command completion, model selection, scrolling within its native interface,
and extension interactions. Opening the TUI or sending terminal input selects
native presentation. Any pending structured extension prompt is moved to
the native UI of the same Pi process. Chat uses the structured session UI
when it is the active presentation.

Fleet subscribes to Chat and TUI on the [browser transport](#fleet-browser-transport).
An active logical subscription holds a temporary session reference until it
is removed, the browser connection closes, or the device connection closes.
The standalone Agent and older clients can still use the authenticated
session SSE and terminal HTTP endpoints; Fleet does not use them.

Gateway loads the user's installed Pi SDK and hosts Pi's `InteractiveMode`
against the same `AgentSessionRuntime` used for messages and session state.
The Hub–Gateway protocol relays component data and responses. Legacy terminal
clients can still read the bounded terminal history and send input through
the device protocol. These operations have a separate rate limit. Neither
side logs terminal input or output.

Commands that change or close a session must be reflected in Fleet from Pi's
authoritative state. Pi credentials remain on the device. Event-triggered
refreshes must retain previously loaded history. The SDK currently returns the
full message array to Gateway before Gateway pages it.
A missing ID is
reported as 404; an offline device or failed Pi startup is reported as 503.
An existing session loaded from disk is not temporary even when its current
branch has no messages. The displayed snapshot is refreshed by session change
events; changes made by a separate Pi process are not guaranteed to appear in
an already loaded process.

### Initial Pi state probe

`POST /api/fleet/devices/{id}/pi-state` requires Fleet user authentication and
only accesses devices owned by that identity. It sends a `pi.get_state` request
on an active WebSocket connection and returns the Pi state; offline, timeout,
or Pi failures return a bounded error without device-local paths or credentials.
The Gateway starts an ephemeral worker using the installed Pi SDK, requests
its state, and stops the process afterward. This is an ephemeral diagnostic,
not a real session lookup. Concurrent outstanding Hub requests have unique IDs;
they are rejected on disconnect or timeout and are never automatically replayed.
