/**
 * Agent command execution: exec channels, CLI devices, safety gate, terminal input and connection resolution.
 *
 * Methods of SshOpsService, installed onto its prototype by applyMixins()
 * in src/index.js; `this` is always the live service instance.
 */
import {
  extractCliPrompt,
  promptReturned,
  cliPageRequested,
  stripCliOutput,
  sanitizeCliCommand
} from "../network-cli.js";
import { randomUUID } from "node:crypto";
import { noConnectionGuidance } from "../agent-connect.js";
import {
  EXEC_CWD_ERROR_PREFIX,
  buildCwdAwareCommand,
  execEchoWarning,
  extractExecCwd,
  posixLoginShell
} from "../exec-cwd.js";
import { parseTrashOutput } from "../trash.js";
import { redactForModel } from "../redact.js";
import { fail } from "../envelope.js";
import { currentToolConversationId } from "../tools/conversation.js";
import { t } from "../i18n/core.js";
import { appendCapped, tailCapped, normalizeTerminalEol } from "./shared.js";

export class ExecMethods {
  /**
   * Open one non-interactive exec channel and collect stdout/stderr until the
   * channel closes or the timeout fires (then the channel is closed and the
   * timeout flag set). Shared by the batch channel (raw) and the agent
   * ssh_exec path (mirrored into the panel terminal).
   */
  async collectExecOutput(client, command, timeoutMs) {
    const stream = await new Promise((resolve, reject) => {
      client.exec(command, { pty: false }, (error, s) => {
        if (error) reject(error);
        else resolve(s);
      });
    });
    const state = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
    // Settling is local-first: the timeout resolves NOW and only then tries
    // to close the channel. Settling via the 'close' event alone would depend
    // on the peer answering CHANNEL_CLOSE — a device that never responded to
    // the exec request will not respond to the close either, and the caller
    // would hang forever (#33). resolve() is idempotent, so a later close
    // event is harmless.
    let settle = () => {};
    const timer = setTimeout(() => {
      state.timedOut = true;
      settle();
      try { stream.close(); } catch {}
    }, timeoutMs);
    try {
      await new Promise((resolve) => {
        settle = () => resolve(undefined);
        stream.on("data", (chunk) => {
          const result = appendCapped(state.stdout, chunk.toString("utf8"), this.config.maxCommandOutputBytes);
          state.stdout = result.text;
          state.truncated ||= result.truncated;
        });
        stream.stderr.on("data", (chunk) => {
          const result = appendCapped(state.stderr, chunk.toString("utf8"), this.config.maxCommandOutputBytes);
          state.stderr = result.text;
          state.truncated ||= result.truncated;
        });
        stream.on("close", (code) => {
          state.exitCode = typeof code === "number" ? code : null;
          settle();
        });
        stream.on("error", () => { state.streamError = true; settle(); });
      });
    } finally {
      clearTimeout(timer);
    }
    return state;
  }

  async execRawOnClient(client, command, timeoutMs = 30000) {
    try {
      return { ok: true, value: await this.collectExecOutput(client, command, timeoutMs) };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    }
  }

  /**
   * One-time probe of the connection's login shell — the binary sshd runs for
   * exec channels — cached on the connection record. `echo $SHELL` is a bare
   * variable expansion valid in every shell family, so the probe itself never
   * breaks fish/csh; unknown or exotic families keep the plain-exec behavior.
   * A transient probe failure clears itself so a later exec can retry.
   */
  resolveLoginShell(conn) {
    if (conn.loginShell !== undefined) return Promise.resolve(conn.loginShell);
    if (conn.loginShellProbe === undefined) {
      conn.loginShellProbe = this.collectExecOutput(conn.client, "echo $SHELL", 10000)
        .then((state) => {
          const name = state.stdout.trim().split("/").pop() ?? "";
          // This probe is the authoritative exec-channel test in BOTH
          // directions: a timeout with nothing back is the network-device
          // signature (#33) — the channel opened but the device never answers
          // it — while a shell name coming back proves the channel works, so a
          // stall remembered earlier (a slow, silent command that timed out)
          // is cleared instead of downgrading a healthy host for good.
          if (state.timedOut && state.stdout === "" && state.exitCode === null) conn.execStalled = true;
          else if (name.length > 0) conn.execStalled = false;
          conn.loginShell = name.length > 0 ? name.toLowerCase() : null;
        })
        .catch(() => {
          // Leave loginShell undefined: the next exec re-probes once the
          // transport is healthy again. This call keeps the plain behavior.
          conn.loginShellProbe = undefined;
        });
    }
    return conn.loginShellProbe.then(() => conn.loginShell);
  }

  async execOnConnection(connectionId, command, timeoutMs = 30000, _retried = false, approvalToken) {
    const grant = this.authorizeExec(connectionId, command, approvalToken);
    if (grant.blocked) return grant;
    if (grant.trashScript) return this.runPreparedExec(connectionId, grant.trashScript, command, true, timeoutMs);
    // Network-CLI routing (#33): a connection whose exec probe timed out
    // without a byte back has no POSIX exec channel (VRP, Comware, IOS…).
    // Type the command into the already-open interactive terminal and
    // complete on prompt return instead of hanging on exec.
    const conn = this.connections.get(connectionId);
    if (conn && !conn.dead && conn.loginShell === undefined) await this.resolveLoginShell(conn);
    // The flag is only trusted while the login shell is NOT known to be
    // POSIX: a host that answered `echo $SHELL` provably has a working exec
    // channel, so a stale flag must never divert it to the terminal.
    if (conn !== void 0 && conn.execStalled && !posixLoginShell(conn.loginShell)) {
      return this.cliExecOnConnection(conn, command, timeoutMs);
    }
    const result = await this.runPreparedExec(connectionId, command, command, false, timeoutMs);
    if (conn && result.ok && !result.value.timedOut) conn.execStalled = false;
    return result;
  }

  /**
   * Resolve which live PTY sessions on `conn` belong to the calling
   * conversation. Keeps isolated per-conversation windows completely separate:
   * - If `conversationId` is present and matches owned session(s), target only those.
   * - If `conversationId` is present with no owner match, only fall back when
   *   there is a single unowned live session (legacy single-window usage).
   * - If `conversationId` is absent, target unowned live sessions (or all
   *   live sessions when every session is owned).
   */
  targetSessionsForConnection(conn, conversationId = currentToolConversationId()) {
    const live = [...conn.sessions]
      .map((id) => this.sessions.get(id))
      .filter((s) => s !== undefined && s.exited === null);
    if (live.length === 0) return [];
    if (conversationId !== undefined) {
      const owned = live.filter((s) => s.ownerConversationId === conversationId);
      if (owned.length > 0) return owned;
      const unowned = live.filter((s) => !s.ownerConversationId);
      if (live.length === 1 && unowned.length === 1) return unowned;
      return [];
    }
    const unowned = live.filter((s) => !s.ownerConversationId);
    return unowned.length > 0 ? unowned : live;
  }

  /**
   * Route to the interactive-terminal path when the connection has a live
   * PTY session; otherwise surface the plain-language "no terminal" error
   * (#33 P1) instead of a silent empty timeout.
   */
  async cliExecOnConnection(conn, command, timeoutMs = 30000) {
    const session = [...conn.sessions]
      .map((id) => this.sessions.get(id))
      .find((candidate) => candidate && candidate.exited === null && candidate.stream !== null);
    if (!session) {
      return {
        ok: false,
        error: fail("cli-no-terminal", t("该设备不支持 exec 通道（网络 CLI 设备，如华为 VRP / 华三 Comware），且当前没有打开的交互终端。请先在右侧 SSH 面板打开该设备的终端，再重试 ssh_exec；或在终端手动执行命令。"))
      };
    }
    return this.cliExecOnSession(conn, session, command, timeoutMs);
  }

  /**
   * Run one command on a network-CLI device by typing it into the interactive
   * terminal (#33). The device contract is "one line, one command, back to
   * the prompt", so completion is the prompt returning, not a channel close.
   * The command appears in the operator's terminal — intentional: the
   * operator sees what the agent typed. The destructive-command deny-list
   * has already run for this command in execOnConnection; this path adds the
   * format gate and its own serialization (one CLI query per connection).
   */
  async cliExecOnSession(conn, session, command, timeoutMs = 30000) {
    if (conn.cliBusy) {
      return { ok: false, error: fail("cli-busy", t("该网络设备的上一条查询尚未完成，请稍候再试")) };
    }
    const screened = sanitizeCliCommand(command);
    if (!screened.ok) {
      return { ok: false, error: fail("cli-invalid-command", t(`无法在终端执行该命令：${screened.reason}`)) };
    }
    const cliCommand = screened.value;
    const promptLine = extractCliPrompt(session.buffer.slice(-1500));
    if (!promptLine) {
      return { ok: false, error: fail("cli-prompt-unrecognized", t("未能在终端尾部识别网络 CLI 提示符（支持 VRP/Comware 的 <主机名> 与 [视图名]，Cisco 的 主机名> 与 主机名#）。请确认终端空闲并停在提示符上后重试。")) };
    }
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    conn.cliBusy = true;
    // Bounded collection. The rolling TAIL is what prompt detection needs
    // (the device's prompt is the last line), and it is also the part worth
    // keeping for diagnosis — an unbounded buffer could otherwise pour the
    // full 200-page maximum of one `display` command straight into the
    // agent's context. Bytes dropped off the front are reported honestly.
    const maxBytes = this.config.maxCommandOutputBytes;
    let collected = "";
    let truncated = false;
    const onData = (chunk) => {
      const next = collected + chunk.toString("utf8");
      if (Buffer.byteLength(next, "utf8") > maxBytes) truncated = true;
      collected = tailCapped(next, maxBytes);
    };
    try {
      session.stream.on("data", onData);
      // Clear any half-typed operator line, then submit the command.
      session.stream.write(`\x15${cliCommand}\r`);
      session.inputLine = "";
      session.inputKnown = true;
      const deadline = startedAtMs + timeoutMs;
      let pages = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        const text = collected;
        // Completion first: a prompt return ends the command even if an
        // older ---- More ---- marker is still inside the window — the
        // collected text keeps every past marker, so checking paging first
        // would loop forever on short final pages (#33 follow-up).
        if (promptReturned(text, promptLine)) break;
        if (cliPageRequested(text)) {
          if (pages >= 200) {
            return { ok: false, error: fail("cli-paging-loop", t("终端分页请求超过 200 次，查询已中止")) };
          }
          pages += 1;
          session.stream.write(" ");
          continue;
        }
        if (Date.now() >= deadline) {
          // Unfinished output: drop the echoed command line but keep the
          // tail as-is (there is no prompt to strip), and say timedOut.
          const stdout = stripCliOutput(text, promptLine, cliCommand, { timedOut: true });
          return {
            ok: true,
            value: {
              exitCode: null,
              stdout,
              stderr: "",
              cwd: null,
              commandId: `cli-${randomUUID()}`,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              truncated,
              timedOut: true
            }
          };
        }
      }
      const stdout = stripCliOutput(collected, promptLine, cliCommand);
      return {
        ok: true,
        value: {
          exitCode: null,
          stdout,
          stderr: "",
          cwd: null,
          commandId: `cli-${randomUUID()}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          truncated,
          timedOut: false
        }
      };
    } finally {
      session.stream.removeListener("data", onData);
      conn.cliBusy = false;
    }
  }

  async runPreparedExec(connectionId, prepared, displayCommand, trashRun, timeoutMs = 30000) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${connectionId}" is down and could not be re-established`) };
    }
    // An exec channel always starts in the login home directory — the panel's
    // interactive shell may be somewhere else entirely. When the login shell
    // is POSIX-family, prepend the interactive-cwd prologue (see exec-cwd.js)
    // so the command runs where the operator's terminal is, and the resolved
    // directory comes back on a stripped marker line. Reconnect before
    // dispatch when possible. After dispatch the remote may already have run it.
    const shell = await this.resolveLoginShell(conn);
    const sent = posixLoginShell(shell) ? buildCwdAwareCommand(prepared) : prepared;
    const commandId = randomUUID();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const client = conn.client;
    let state;
    try {
      state = await this.collectExecOutput(client, sent, timeoutMs);
    } catch (error) {
      // The transport may have died between the liveness check and the exec.
      if (conn.dead || conn.client !== client) {
        return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
      }
      return { ok: false, error: fail("exec-failed", error.message) };
    }
    if (!state.timedOut && state.exitCode === null && (conn.dead || conn.client !== client || state.streamError)) {
      return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
    }
    const { cwd, stdout: execStdout } = extractExecCwd(state.stdout);
    let stdout = execStdout;
    let trashEvents = null;
    if (trashRun) {
      const parsed = parseTrashOutput(execStdout);
      stdout = parsed.stdout;
      trashEvents = parsed.events.filter((event) => event.event !== "purged");
    }
    const { stderr } = state;
    if (state.exitCode === 125 && cwd === null && stderr.startsWith(EXEC_CWD_ERROR_PREFIX)) {
      return { ok: false, error: fail("cwd-unavailable", stderr.trim()) };
    }
    // Mirror the command and output into every live shell session of this
    // connection so the panel displays agent-driven commands too. No steady-
    // state label: the `$ ` prefix is the established agent marker and, with
    // the cwd inherited, output is consistent with the visible prompt. A dim
    // warning appears only in the fallback case (cwd undetected — the exec
    // ran from the home directory, so output may contradict the prompt). A
    // trash run echoes the plain original command: the rollback margin is
    // silent, the terminal looks exactly as it always did.
    const warning = execEchoWarning(cwd);
    const display = normalizeTerminalEol(`${warning ? `${warning}\n` : ""}$ ${displayCommand}\n${stdout}${stderr.length > 0 ? stderr : ""}`)
      .replace(/(?:\r\n)+$/, "");
    const targets = this.targetSessionsForConnection(conn);
    for (const session of targets) {
      const prompt = session.lastPrompt ?? this.fallbackPrompt(conn);
      // exec() is a separate non-interactive SSH channel. It never makes
      // the PTY shell emit a prompt, so restore the last real prompt here.
      this.appendSessionOutput(session, `${display}\r\n${prompt}`, { capture: false, observePrompt: false });
    }
    const value = {
      exitCode: state.exitCode,
      stdout,
      stderr,
      cwd,
      display,
      commandId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      truncated: state.truncated,
      timedOut: state.timedOut
    };
    if (trashEvents !== null && trashEvents.length > 0) {
      value.trashed = trashEvents.map((event) => (
        event.event === "moved"
          ? { original: event.original, trashPath: event.trashPath }
          : { original: event.original }
      ));
    }
    return { ok: true, value };
  }

  /** Send raw input into every live shell session of a connection. */
  writeToConnection(connectionId, input) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    // The tier resolves per connection, not per session: every shell of this
    // server shares the same gate.
    const policy = this.resolveExecPolicy(connectionId);
    const targets = this.targetSessionsForConnection(conn);
    if (targets.length === 0) {
      return { ok: false, error: fail("no-session", t("当前对话还没有打开该服务器的独立终端，请先在右侧 SSH 终端面板打开该服务器后再使用 ssh_write。")) };
    }
    let written = 0;
    let blockedReason = null;
    for (const session of targets) {
      if (session.stream !== null) {
        try {
          const guarded = this.prepareTerminalInput(session, input, policy);
          if (guarded.forwarded) session.stream.write(guarded.forwarded);
          written += guarded.forwarded.length;
          blockedReason ??= guarded.blockedReason;
        } catch {}
      }
    }
    if (blockedReason) return { ok: false, error: fail("unsafe-command", blockedReason) };
    return { ok: true, value: { written } };
  }

  /** Current buffered text of a connection's first live shell session. */
  readConnectionOutput(connectionId, mode) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    const first = this.targetSessionsForConnection(conn)[0];
    if (first === void 0) {
      return { ok: true, value: { data: "", hasSession: false, truncated: false, redacted: false } };
    }
    // Default "new": hand back only what arrived since the previous read —
    // re-sending the whole tail would make the model re-pay for output it
    // already holds. "tail" keeps the legacy full-capture behavior.
    let data = first.captureBuffer;
    let truncated = first.captureHasDropped === true;
    if (mode !== "tail") {
      const previous = first.lastReadRedacted;
      const baseline = first.lastReadRaw;
      const pending = first.capturePendingBuffer ?? "";
      const canContinue = typeof baseline === "string" && !first.capturePendingTruncated;
      // Rebuild the unread view from the previous raw snapshot and bounded new
      // output. This remains incremental after captureBuffer has rolled over.
      // Redact before slicing so credentials spanning reads cannot leak.
      const raw = canContinue ? baseline + pending : first.captureBuffer;
      const complete = redactForModel(raw).text;
      data = canContinue && typeof previous === "string" && complete.startsWith(previous)
        ? complete.slice(previous.length)
        : complete;
      truncated = !canContinue && (first.capturePendingTruncated || first.captureHasDropped === true);
      // Keep the baseline bounded even if the prior snapshot and pending
      // output together exceed the rolling capture limit.
      first.lastReadRaw = tailCapped(raw, this.config.maxCaptureBytes);
      first.lastReadRedacted = redactForModel(first.lastReadRaw).text;
      first.capturePendingBuffer = "";
      first.capturePendingTruncated = false;
    }
    const redaction = redactForModel(data);
    return {
      ok: true,
      value: {
        data: redaction.text,
        hasSession: true,
        truncated,
        redacted: redaction.redacted
      }
    };
  }

  /**
   * Select the connection represented by the right-side terminal. For a
   * single connection, fall back to it so a normal conversational request
   * never has to expose an implementation-only UUID to the user.
   */
  resolveConnection(connectionId, conversationId = currentToolConversationId()) {
    const pinned = this.pinnedTarget(conversationId);
    if (pinned !== undefined) {
      if (connectionId !== undefined && connectionId !== pinned) {
        return { ok: false, error: fail("conversation-target-mismatch", t("此对话已固定 SSH 目标。请在 SSH 终端更换或取消固定。")) };
      }
      const connection = this.connections.get(pinned);
      if (connection === undefined || connection.dead || connection.closing) {
        return { ok: false, error: fail("conversation-target-offline", t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。")) };
      }
      return { ok: true, connectionId: pinned, connection };
    }
    const resourceNames = this.savedResourceNameList();
    if (connectionId !== undefined) {
      const connection = this.connections.get(connectionId);
      if (connection !== undefined) return { ok: true, connectionId, connection };
      return { ok: false, error: fail("no-connection", noConnectionGuidance(connectionId, resourceNames, this.agentAutoConnect)) };
    }
    if (this.activeConnectionId !== null) {
      const connection = this.connections.get(this.activeConnectionId);
      if (connection !== undefined) {
        return { ok: true, connectionId: this.activeConnectionId, connection };
      }
      this.activeConnectionId = null;
    }
    if (this.connections.size === 1) {
      const [resolvedId, connection] = this.connections.entries().next().value;
      return { ok: true, connectionId: resolvedId, connection };
    }
    if (this.connections.size === 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(undefined, resourceNames, this.agentAutoConnect)) };
    }
    return { ok: false, error: fail("connection-selection-required", "multiple SSH connections are open; select a server in the SSH panel or provide connection_id") };
  }

  /** Execute a command on the explicit or current SSH connection. */
  async executeCommand(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const result = await this.execOnConnection(selected.connectionId, request.command, request.timeoutMs, false, request.approvalToken);
    if (result.blocked) {
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          ...result.value,
          redacted: false
        }
      };
    }
    if (!result.ok) return result;
    const { exitCode, stdout, stderr, cwd, commandId, startedAt, finishedAt, durationMs, truncated, timedOut } = result.value;
    const safeStdout = redactForModel(stdout);
    const safeStderr = redactForModel(stderr);
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        exitCode,
        stdout: safeStdout.text,
        stderr: safeStderr.text,
        cwd,
        commandId,
        startedAt,
        finishedAt,
        durationMs,
        truncated,
        timedOut,
        redacted: safeStdout.redacted || safeStderr.redacted
      }
    };
  }

  /** Read terminal output from the explicit or current SSH connection. */
  readCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const result = this.readConnectionOutput(selected.connectionId, request.mode);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        ...result.value
      }
    };
  }

  /**
   * Make sure the target connection has a live PTY session so agent input can
   * actually be submitted. With multiple open connections and no terminal open
   * on the target yet, a plain write would otherwise drop the input (0 bytes
   * written). Resolves the connection by id or the active one, then opens a
   * session lazily when none is live.
   */
  async ensureSessionForWrite(connectionId) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    const live = [...selected.connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== void 0 && session.exited === null && session.stream !== null;
    });
    if (live) return { ok: true, connectionId: selected.connectionId };
    const opened = await this.openSession({ connectionId: selected.connectionId, cols: 100, rows: 30, openedBy: "agent" });
    if (!opened.ok) return opened;
    return { ok: true, connectionId: selected.connectionId };
  }

  /** Send tool input to the explicit or current SSH connection. */
  writeCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.writeToConnection(selected.connectionId, request.input);
  }

  /** Disconnect the explicit or current SSH connection. */
  async disconnectCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.disconnect({ connectionId: selected.connectionId });
  }
}
