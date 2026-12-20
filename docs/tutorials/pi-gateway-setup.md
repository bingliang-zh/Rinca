# Fleet 设备接入（target 设计：hub-fleet-gateway）

`hub-fleet-gateway` 在设备上运行，主动连接 Hub，并在需要时启动本地 Pi 会话。旧版 `start:harness` 和 `PI_HARNESS_RUNTIMES_FILE` 已移除，不适用于 Fleet。

1. 在 Hub 的 Fleet 页面打开 **Connect a device**，选择对应 shell 的安装命令。命令中内嵌的是一次性 **enrollment token**（24 小时有效、单次使用）；owner 归属由 Hub 服务端记住，设备端不需要也不输入 Hub API key。
2. 在要连接的设备上打开交互式终端，执行弹窗里的命令。auth-off Hub 无需 token。配置了 Headscale 的 Hub 会在注册时让设备加入其托管 tailnet（每 key 一个 tag，见 [Spec 63](../spec/63-unified-device-enrollment.md)）。
3. 等安装器确认已连接，再回到 Fleet 查看设备。Gateway 单独保存设备 token（`~/.hub-fleet-gateway/credentials.yaml`），不保存 enrollment token。是否让本地 Pi 使用 Hub 的模型，由安装时的独立选项决定——那一步才单独询问你的 Hub API key。

多 Hub、服务管理和卸载说明见 [Gateway README](../../hub-fleet-gateway/README.md)。当前架构见 [Spec 61](../spec/61-hub-device-gateway.md)，QUIC 配置见 [Spec 62](../spec/62-hub-fleet-gateway-api-protocol.md#传输协议发现与连接)，注册与 tailnet 隔离见 [Spec 63](../spec/63-unified-device-enrollment.md)。旧的托管容器、卷和销毁流程不属于 Fleet 安装；需要回滚或清理时，见[部署规范](../../deploy/SPEC.md#fleet-and-the-retired-hosted-overlay)。
