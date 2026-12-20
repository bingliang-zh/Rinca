# 在本地设备上连接 Hub Fleet

`hub-gateway` 在设备上运行，主动连接 Hub，并在需要时启动本地 Pi 会话。旧版 `start:harness` 和 `PI_HARNESS_RUNTIMES_FILE` 已移除，不适用于 Fleet。

1. 在 Hub 打开 **Fleet → Devices → + Connect**，选择 macOS/Linux 或 Windows。
2. 在要连接的设备上打开交互式终端，执行弹窗里的命令。需要认证时，在终端提示中输入 Hub API key；不要把 key 写进命令行。
3. 等安装器确认已连接，再回到 Fleet 查看设备。Gateway 单独保存设备 token，不在设备配对配置里保存 Hub API key。是否让本地 Pi 使用 Hub 的模型，由安装时的独立选项决定。

默认优先使用 WebSocket。要显式选择 QUIC，需要用 Node.js 24 或更新版本安装或升级 Gateway，再在 `config.yaml` 把 Hub 条目改成 `{ url: "https://hub.example.com", protocol: quic }`，然后重启 Gateway。Hub 必须配置并发布 HTTP/3 UDP 监听；证书必须对该 Hub 主机名有效。连接失败不会自动切换到 WebSocket。

在 Fleet 的 **Chat** 视图，可以让 Pi 用 `read` 打开设备上的截图，例如「用 `read` 打开 `/tmp/screenshot.png`」。Pi 返回的图片会直接显示在工具结果旁，点图可打开原图。不需要直连设备或另外配置 tunnel；只贴本地路径不等于发送图片。`read` 是普通 Pi 工具调用，图片也可能进入所选模型的上下文，请勿用它预览不应交给该模型的内容。

多 Hub、服务管理和卸载说明见 [Gateway README](../../gateway/README.md)。当前架构见 [Spec 61](../spec/61-hub-device-gateway.md)，QUIC 配置见 [Spec 62](../spec/62-hub-gateway-api-protocol.md#传输协议发现与连接)。旧的托管容器、卷和销毁流程不属于 Fleet 安装；需要回滚或清理时，见[部署规范](../../deploy/SPEC.md#fleet-and-the-retired-hosted-overlay)。
