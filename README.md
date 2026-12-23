# agy-ssh-ops

Native Antigravity plugin (MCP Server + MCP Apps UI + Lifecycle Hooks) for remote server operations and multi-engine database management.

> Ported from [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops) as a standalone Antigravity-native project with zero DSH/Cordis dependencies.

## Features

- **Right Side Pane (`aux_pane` — SSH Terminal)**: Interactive xterm.js terminal with server-buffered reconnect replay, theme sync, search, zoom, SFTP browser & editor, port forwarding tunnels, session logs, database workbench, and operator approval banner.
- **Left Sidebar Full Page (`global` — SSH Ops)**: Manage servers, groups, shared credentials, jump hosts, SOCKS5/HTTP CONNECT proxies, OpenSSH imports, DSH-compatible encrypted backups, AI safety policies, and feature toggles.
- **Per-Conversation Target Pinning (`hooks.json`)**: Automatically binds concurrent Antigravity conversations to their own SSH targets and blocks cross-server access while pinned.
- **41 Model-Facing MCP Tools**: Full SSH session, SFTP, database (MySQL, PostgreSQL, openGauss, SQLite, ClickHouse, Redis, MongoDB), tunnel, session log, and batch execution coverage.
- **Security by Default**:
  - Owner-only (`0600`) local AES-256-GCM encrypted credential vault under `${PLUGIN_DATA}/credentials.enc.json` (no OS Keychain prompts).
  - Secrets, UI RPCs, and dangerous-command approvals run exclusively over `visibility: ["app"]` app-only MCP tools invisible to the LLM.

## Build & Install

```bash
npm install
npm run build
npm run install:local
```

Run the 5-phase test suite (11 tests):

```bash
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
