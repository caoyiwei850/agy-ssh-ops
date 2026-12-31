# AGENTS.md — agy-ssh-ops 架构约束

本文件记录项目已确认的长期技术路线。无论使用 Antigravity 还是 Codex 开发，均须遵循以下约束。

## 1. 核心架构与布局决策（已确认）

- **保留并维持用户熟悉的双位置原生集成布局**：
  - **右侧辅助栏入口（`aux_pane` — `SSH Terminal` / `ui://ssh-ops/panel.html`）**：与宿主「终端」「浏览器」同排（或从「插件 >」进入），负责实时交互式 SSH 终端回显、SFTP 文件管理与传输、端口转发、会话日志、数据库查询与危险命令审批横幅。
  - **左侧全局入口（`global` — `SSH Ops` / `ui://ssh-ops/workbench.html`）**：负责管理服务器、分组、共享凭据、跳板机/代理、OpenSSH 导入、加密备份与 AI 安全策略。
- **不得擅自移除 `aux_pane` 右侧入口**，也不得通过外部 DOM 注入脚本覆盖或打乱 Antigravity 官方左右侧栏布局。
- **保留 MCP Server**，供 Antigravity AI 调用全部运维工具（SSH、SFTP、数据库、隧道、会话日志、审批、按对话锁定目标主机）。
- **共享同一个后端服务与 SSH 连接池**：右侧终端面板、左侧配置页与 AI 共用同一个 `SshOpsService` 和 SSH 连接池，不启动重复后端或重复连接池。
- **可选的独立原生前端（`src/native/`）**：仅作为可选工具保留（包含独立窗口服务与可选侧栏桥），默认**不**自动向官方侧栏注入 DOM（需显式设置 `AGY_SSH_OPS_SIDEBAR=1` 才启用）。

## 2. 安全与宿主红线

- 不修改 Antigravity 原版应用，不破坏官方签名。
- 不依赖 PowerTools 才能运行。
- 不得通过永久开放不受保护的调试端口实现正式运行。
- 保留 256 KiB 分块 + SHA-256 校验 SFTP、连接生命周期保护、定时清理和 `0700` 私有 IPC（`pool.sock` / `ops.sock`）等底层安全加固。

## 3. 版本与数据规范

- 当前正式目标版本：`v0.2.3`。
- 统一源码（`package.json`、`package-lock.json`、`plugin.json`、`src/mcp/server.js`）、构建产物与安装入口的版本号。
- 保留现有服务器配置、凭据与用户数据（`~/.gemini/` 及既有数据目录）。
- 未经明确指示，不推送 GitHub、不创建 Tag、不对外发布。
