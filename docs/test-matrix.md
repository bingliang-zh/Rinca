# 测试分类与合并门槛

**PR CI** 指提交 PR 后自动执行。**Blocker** 指失败时 `merge-gate` 不放行。**Nightly** 指北京时间每天 02:30 计划执行的完整 CI，不包含单独的手动任务。

| 分类 | 内容 / 命令 | PR CI | Blocker | Nightly |
| --- | --- | :---: | :---: | :---: |
| Security | `secret-audit`：PR 扫增量，夜间扫全量 | 是 | 是 | 是 |
| Static | `pnpm test:static`：Lint、类型、编译和契约 | 是 | 是 | 是 |
| Unit | `pnpm test:unit`：Workspace、工具脚本、Go、协议兼容 | 是 | 是 | 是 |
| Integration | `pnpm test:integration`：真实 HTTP、数据库、WebSocket | 是 | 是 | 是 |
| Storybook | `pnpm test:storybook`：截图、Fleet 和 Admin 浏览器回归 | 是 | 是 | 是 |
| Deploy | `pnpm test:deploy`：部署、备份恢复、安装器 Mock、网络模式 | 是 | 是 | 是 |
| E2E · 设备 | `pnpm test:e2e:devices`：Engine / Fleet 容器链路 | 是 | 是 | 是 |
| E2E · 应用 | `pnpm test:e2e:container`：会话、聊天、图片、TUI | 否 | 否 | 是 |
| Platform · Codex 脚本 | `pnpm test:platform codex --runtime`：本机 Shell 和 PowerShell 安装器回归 | 是 | 是 | 是 |
| Platform · Codex 容器 | `pnpm test:platform codex`：Windows 安装脚本，Linux 容器内运行 PowerShell 7 | 否 | 否 | 是 |
| Platform · Engine | Linux 原生 VM，Auth-Off / Auth-On | 否 | 否 | 是 |
| Platform · Fleet | Linux 原生 VM 双模式、macOS 和 Windows 冒烟、Windows Auth-On | 否 | 否 | 是 |
| Storybook AI | `pnpm test:sb:ai`：手动 AI 审查 | 否 | 否 | 否 |

**分支保护只要求 `merge-gate`。** 它检查安全扫描和所有 PR 分组是否成功，失败、取消或整组跳过都不能通过。切换时先确认新检查已在 PR 上运行，再替换旧的必需检查。

分类不等于 Runner：部署和设备 E2E 共享镜像；应用 E2E 和 Codex 在夜间共用一次容器构建。Codex 不属于业务 E2E，也不代表已经通过 Windows 真机验证。

[命令与环境准备](TESTING.md) · [CI 工作流](../.github/workflows/ci.yml)
