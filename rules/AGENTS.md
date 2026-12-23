# SSH Ops Safety Rules

- **Never bypass the command safety gate.** If `ssh_exec`, `sftp_delete`, `ssh_terminal_context`, or session-log reading is rejected or awaiting operator approval, do not retry with obfuscated shell syntax, interpreter one-liners, or alternative paths. Inform the operator clearly so they can approve in the SSH Terminal banner or run the command manually.
- **Never expose secrets.** Do not ask the user to paste passwords or PEM private keys into chat when a saved SSH resource or the encrypted UI credential dialog can be used instead. Never echo resolved credentials or secret files back to the user.
- **Respect local vs remote filesystem boundaries.** Local tools always act on the user's workstation; remote changes must go through `sftp_*` or `ssh_exec`.
- **Keep database mutations safe.** Prefer read-only `db_query` / `db_preview` / `db_explain` for diagnostics; confirm scope before running destructive DDL/DML through `db_execute` or transactions.
