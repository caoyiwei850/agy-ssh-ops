[中文](./README.md) · **English**

---

# agy-ssh-ops

Native **Google Antigravity** plugin (MCP Server + MCP Apps UI + Lifecycle Hooks) for remote server operations and multi-engine database management. Zero DSH/Cordis dependencies, ported from [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops).

## Features

- **Right Side Pane (`aux_pane` — SSH Terminal)**: Interactive xterm.js terminal with server-buffered reconnect replay, theme sync, search, zoom, SFTP browser & editor, port forwarding tunnels, session logs, database workbench, and operator approval banner.
- **Side pane SFTP transfers** use 256 KiB chunks with progress, cancellation and per-chunk retries. Uploads use a remote temporary file until the client and plugin server agree on byte count and SHA-256. Downloads write to the selected file when available. The browser Blob fallback requires storage proportional to the file size. Restart interrupted transfers manually. The plugin attempts cleanup on cancellation or after two idle minutes. A dropped connection may leave a temporary file on the server.
- **Left Sidebar Full Page (`global` — SSH Ops)**: Manage servers, groups, shared credentials, jump hosts, SOCKS5/HTTP CONNECT proxies, OpenSSH imports, DSH-compatible encrypted backups, AI safety policies, and feature toggles.
- **Per-Conversation Target Pinning (`hooks.json`)**: Automatically tracks each conversation's `conversationId`, pins concurrent conversations to separate SSH targets, and blocks cross-server access while pinned.
- **41 Model-Facing MCP Tools**: Full SSH session, SFTP, database (MySQL, PostgreSQL, openGauss, SQLite, ClickHouse, Redis, MongoDB), tunnel, session log, and batch execution coverage.
- **Security by Default**:
  - Owner-only (`0600`) local AES-256-GCM encrypted credential vault under `${PLUGIN_DATA}/credentials.enc.json` (no OS Keychain prompts).
  - Secrets, UI RPCs, and dangerous-command approvals run exclusively over `visibility: ["app"]` app-only MCP tools invisible to the LLM.

## Install

```bash
git clone https://github.com/caoyiwei850/agy-ssh-ops.git
cd agy-ssh-ops
npm install
npm run build
npm run install:local
```

Then enable **SSH Ops** in Antigravity Plugins (refresh or restart Antigravity if the side pane does not appear immediately).

## Test

Run the 5-phase test suite (11 tests):

```bash
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
