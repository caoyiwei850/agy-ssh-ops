---
name: ssh-ops
description: Drive remote Linux/Unix servers, SFTP file transfers, SSH port forwarding, session logs, and MySQL/PostgreSQL/Redis/MongoDB databases via the ssh-ops MCP Server and interactive side-pane terminal. Use whenever the user asks to connect to a server, run remote commands, inspect logs, edit remote files, set up tunnels, or query remote databases.
---

# SSH Ops Workflow

## Core Entrypoints
- Call `ssh_ops_open_terminal` to open or focus the interactive right side pane (`SSH Terminal`, SFTP, Tunnels, Logs, Database).
- Call `ssh_ops_open_workbench` when the user wants to manage saved servers, groups, shared credentials, OpenSSH imports, encrypted backups, or AI execution policies in full-page mode.

## Standard Operating Procedure
1. **Discover active target first**: Call `ssh_list` before assuming a server is connected. If an active connection already exists and the user refers to "the server", target it directly without asking for redundant coordinates.
2. **Saved servers & auto-connect**: Only use `ssh_connect_profile` when `ssh_list` reports saved resources (meaning the operator opted in to AI auto-connect). Otherwise ask the operator to connect from the `SSH Terminal` panel.
3. **Remote files vs local workspace**: Built-in local file tools (`read_file`, `edit_file`, `run_command`) operate on the local machine. Always use `sftp_*` or `ssh_exec` for remote server paths.
4. **Database operations**: Use `db_connect` (supporting `via_ssh: "auto"` to tunnel loopback databases through the active SSH server), then inspect schema with `db_list_tables` / `db_describe_table` before running bounded `db_query` / `db_preview` calls.
5. **High-risk command approval**: Destructive commands (`rm`, `drop`, `truncate`, `dd`, `docker rm`, `kubectl delete`, `reboot`, etc.) are gated by the host safety policy and require operator confirmation in the `SSH Terminal` approval banner. Never try to evade or rephrase a rejected command.
