**中文** · [English](./README.en.md)

---

# agy-ssh-ops

面向 **Google Antigravity** 的原生 SSH 运维插件（MCP Server + MCP Apps UI + 生命周期 Hooks），零 DSH/Cordis 依赖，源自 [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops)。

## 核心功能

- **右侧边栏（`aux_pane` — SSH Terminal）**：内置 xterm.js 交互式终端（断线缓冲续读、主题同步、缩放、搜索）、SFTP 文件浏览与在线编辑、端口转发隧道、会话日志、数据库查询面板与危险命令审批横幅。
- **侧边栏 SFTP 传输**支持 256 KiB 分块、进度、取消和分块重试。上传先写远端临时文件，客户端与插件服务端校验字节数和 SHA-256 后再改名。下载优先直接写入所选文件，宿主限制保存对话框时改用浏览器 Blob 下载，所需存储空间随文件大小增长。中断后需重新发起，未提交的上传在取消或闲置两分钟后尝试清理，断网时远端可能残留临时文件。
- **左侧全局页（`global` — SSH Ops）**：管理服务器与分组、共享凭据、跳板机与 SOCKS5/HTTP CONNECT 代理、OpenSSH 配置导入、兼容 DSH 的加密备份、AI 安全策略与功能开关。
- **按对话绑定主机（`hooks.json`）**：自动识别当前对话 `conversationId`，多对话并发时各自锁定目标主机并拦截跨机操作。
- **41 个模型工具**：覆盖 SSH 会话、SFTP、多引擎数据库（MySQL / PostgreSQL / openGauss / SQLite / ClickHouse / Redis / MongoDB）、隧道、会话日志与批量执行。
- **安全默认**：
  - 本机 `0600` 权限 AES-256-GCM 加密凭据库（`${PLUGIN_DATA}/credentials.enc.json`，无系统 Keychain 弹窗）。
  - 凭据写入、UI RPC、危险命令审批仅走 `visibility: ["app"]` 私有工具，模型不可见、不可调用。

## 安装

```bash
git clone https://github.com/caoyiwei850/agy-ssh-ops.git
cd agy-ssh-ops
npm install
npm run build
npm run install:local
```

运行完后，在 Antigravity 插件管理页启用 **SSH Ops**（如侧边栏未立即出现，刷新或重启一次 Antigravity）。

## 测试

运行 5 阶段测试套件（共 11 个测试）：

```bash
npm test
```

## 开源协议

MIT — 详见 [LICENSE](./LICENSE)。
