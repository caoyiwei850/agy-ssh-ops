/**
 * PTY shell sessions: open/write/read, terminal context, streaming push, output capture and exit bookkeeping.
 *
 * Methods of SshOpsService, installed onto its prototype by applyMixins()
 * in src/index.js; `this` is always the live service instance.
 */
import { createTerminalOutput, streamChunks } from "../terminal-output.js";
import { randomUUID } from "node:crypto";
import { noConnectionGuidance } from "../agent-connect.js";
import { buildCwdAwareCommand, EXEC_CWD_MARKER, extractExecCwd, posixLoginShell } from "../exec-cwd.js";
import { redactForModel } from "../redact.js";
import { fail } from "../envelope.js";
import { SHELL_FAMILY_PROBE, ShellIntegrationTracker, parseShellFamilyProbe, shellIntegrationCommand } from "../shell-integration.js";
import { noteTerminalInput } from "../ssh-upload-scheduling.js";
import { t } from "../i18n/core.js";
import {
  MAX_SESSIONS,
  MAX_EXIT_TOMBSTONES,
  decodeData,
  encodeData,
  tailCapped,
  promptFromTerminalData
} from "./shared.js";

/** Keep the last readiness check and PTY write together, with no intervening await. */
async function writeInteractiveLine(service, sessionId, { probeCommand, unsupportedMessage, makeLine }) {
  const notReady = service.checkInteractiveReady(sessionId);
  if (notReady) return { ok: false, error: notReady };
  const session = service.sessions.get(sessionId);
  const conn = service.connections.get(session.connectionId);
  const { client } = conn;
  const { stream, inputRevision = 0 } = session;
  if (!posixLoginShell(await service.resolveLoginShell(conn))) {
    return { ok: false, error: fail("unsupported-shell", unsupportedMessage) };
  }
  const probe = await service.collectExecOutput(client, buildCwdAwareCommand(probeCommand), 5000);
  const changed = service.checkInteractiveReady(sessionId);
  if (changed?.code === "terminal-busy") return { ok: false, error: changed };
  if (changed || service.sessions.get(sessionId) !== session || service.connections.get(session.connectionId) !== conn
      || stream !== session.stream || client !== conn.client || inputRevision !== (session.inputRevision ?? 0)) {
    return { ok: false, error: fail("terminal-changed", t("终端状态已变化，请重试")) };
  }
  // The resolver sees the entire SSH transport. Status 2 (multiple shells)
  // and 1 (no /proc match) both produce an empty cwd. Only status 3 reports
  // a busy shell, and the trailing command can still exit successfully.
  if (probe.stderr?.includes("interactive shell is busy or non-interactive")) {
    return { ok: false, error: fail("terminal-busy", t("交互 shell 忙碌或处于非交互状态，请结束前台程序后重试")) };
  }
  // Login banners may precede the marker. Accept a complete empty marker
  // as well as an encoded directory, but never a partial or malformed reply.
  const stdout = probe.stdout ?? "";
  const marker = stdout.slice(stdout.lastIndexOf(EXEC_CWD_MARKER));
  if (probe.exitCode !== 0 || probe.timedOut || probe.streamError || probe.truncated
      || (!marker.startsWith(EXEC_CWD_MARKER + "\n") && extractExecCwd(marker).cwd === null)) {
    return { ok: false, error: fail("terminal-probe-failed", t("无法确认终端状态，请重试或在终端手动操作")) };
  }
  return service.write({ sessionId, data: encodeData(makeLine(probe.stdout) + "\r") });
}

export class TerminalMethods {
  async openSession(request, activate = true) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    if (this.sessions.size >= MAX_SESSIONS) return { ok: false, error: fail("session-limit", `too many live sessions (${MAX_SESSIONS})`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is down and could not be re-established`) };
    }
    const ownerConversationId = typeof request.conversationId === "string" && request.conversationId.length > 0
      ? request.conversationId
      : null;
    if (ownerConversationId !== null) {
      for (const existingId of conn.sessions) {
        const existing = this.sessions.get(existingId);
        if (existing && existing.exited === null && existing.ownerConversationId === ownerConversationId) {
          if (existing.stream === null && existing.ready) {
            const ok = await existing.ready;
            if (!ok || existing.exited !== null || existing.stream === null) continue;
          }
          if (existing.stream !== null) {
            return {
              ok: true,
              value: {
                sessionId: existing.id,
                connectionId: request.connectionId,
                cols: existing.cols,
                rows: existing.rows,
                alive: true,
                conversationId: ownerConversationId,
                reused: true
              }
            };
          }
        }
      }
      if (request.adoptSessionId && conn.sessions.has(request.adoptSessionId)) {
        const candidate = this.sessions.get(request.adoptSessionId);
        if (candidate && candidate.exited === null && candidate.stream !== null && !candidate.ownerConversationId) {
          candidate.ownerConversationId = ownerConversationId;
          return {
            ok: true,
            value: {
              sessionId: candidate.id,
              connectionId: request.connectionId,
              cols: candidate.cols,
              rows: candidate.rows,
              alive: true,
              conversationId: ownerConversationId,
              reused: true
            }
          };
        }
      }
    }
    const sessionId = randomUUID();
    const cols = request.cols ?? 80;
    const rows = request.rows ?? 24;
    // A saved login command replaces the resource's login shell for this
    // terminal (exec + pty, `ssh -t host bash -l` semantics): the command IS
    // the session. Resolved live from the profile table so an edit applies to
    // the next terminal without a reconnect; a lookup hiccup must not block
    // opening a plain shell, so it degrades to null. Connections without a
    // saved resource (temporary panel connects, agent connects) keep the
    // server's own login shell.
    let loginCommand = null;
    if (conn.profileId) {
      try {
        loginCommand = this.requireProfileTable().get(conn.profileId)?.loginCommand ?? null;
      } catch {}
    }
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const session = {
      id: sessionId,
      connectionId: request.connectionId,
      ownerConversationId,
      openedAt: new Date().toISOString(),
      openedBy: request.openedBy ?? "panel",
      cols,
      rows,
      buffer: "",
      // Browser reads drain `buffer`. Retain a separate bounded capture for
      // an explicit ssh_read without coupling it to UI polling.
      captureBuffer: "",
      captureHasDropped: false,
      // ssh_read "new" keeps a bounded raw baseline plus output received since
      // the last read. Redacting baseline + pending together preserves secrets
      // that span read boundaries, even while captureBuffer rolls over.
      lastReadRaw: undefined,
      lastReadRedacted: undefined,
      capturePendingBuffer: "",
      capturePendingTruncated: false,
      lastPrompt: null,
      waiters: [],
      streamListeners: new Set(),
      // OSC 133 markers, when the shell emits them (enableShellIntegration).
      shellIntegration: new ShellIntegrationTracker(),
      exited: null,
      stream: null,
      ready,
      // The PTY receives keystrokes one at a time. Track the current command
      // locally, then allow or cancel it only when Enter is pressed.
      inputLine: "",
      inputKnown: true
    };
    this.sessions.set(sessionId, session);
    this.exitedSessions.delete(sessionId);
    conn.sessions.add(sessionId);
    try {
      const stream = await new Promise((resolve, reject) => {
        const opened = (error, s) => {
          if (error) reject(error);
          else resolve(s);
        };
        // ssh2 carries agent forwarding and window resize on the exec+pty
        // channel exactly as on a shell channel (global connectConfig flag;
        // session.stream.setWindow), so the two paths converge below.
        if (loginCommand) conn.client.exec(loginCommand, { pty: { term: "xterm-256color", cols, rows } }, opened);
        else conn.client.shell({ term: "xterm-256color", cols, rows }, opened);
      });
      session.stream = stream;
      session.ready = null;
      resolveReady(true);
      stream.on("data", (chunk) => {
        this.appendSessionOutput(session, chunk.toString("utf8"));
      });
      let remoteExit;
      stream.on("exit", (code, signal) => {
        if (Number.isInteger(code)) remoteExit = { code, reason: "remote-exit" };
        else if (signal) remoteExit = { code: 1, reason: "remote-signal" };
      });
      stream.on("close", () => {
        this.recordExit(session, remoteExit ?? { code: 1, reason: "channel-closed" });
      });
      stream.on("error", () => {
        this.recordExit(session, { code: 1, reason: "channel-error" });
      });
      // The panel opens this session immediately after a successful manual
      // connection. Remember it so agent tools can act on the same server
      // without making the model discover an opaque connection id first.
      if (activate) this.activeConnectionId = request.connectionId;
      {
        const conn = this.connections.get(request.connectionId);
        // Recording starts with the session's FIRST output, not with the
        // session: a shell that produces nothing (an accidental tab, a probe)
        // must not leave an empty log behind.
        session.logMeta = {
          sessionId, connectionId: request.connectionId,
          name: conn?.name ?? null, host: conn?.connectConfig?.host ?? conn?.username ?? null,
          port: conn?.connectConfig?.port ?? null, openedBy: session.openedBy,
          startedAt: session.openedAt
        };
      }
    } catch (error) {
      session.ready = null;
      resolveReady(false);
      this.sessions.delete(sessionId);
      conn.sessions.delete(sessionId);
      return { ok: false, error: fail("shell-failed", `could not open shell on connection "${request.connectionId}"${loginCommand ? ` (login command: ${loginCommand})` : ""}: ${error.message}`) };
    }
    return {
      ok: true,
      value: {
        sessionId,
        connectionId: request.connectionId,
        cols,
        rows,
        alive: true,
        ...(ownerConversationId !== null ? { conversationId: ownerConversationId } : {})
      }
    };
  }

  async write(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.exited !== null || session.stream === null) return { ok: false, error: fail("exited", `session "${request.sessionId}" has already exited`) };
    let text;
    try {
      text = decodeData(request.data);
    } catch {
      return { ok: false, error: fail("bad-data", "input is not valid base64") };
    }
    try {
      if (text) {
        // This path is interactive operator input and stays unguarded. The
        // standing boundary is that a human's own keystrokes are never
        // policed; agent calls use writeToConnection()/execOnConnection().
        noteTerminalInput(this.connections?.get(session.connectionId));
        session.stream.write(text);
        this.updateInputMirror(session, text);
      }
    } catch (error) {
      return { ok: false, error: fail("write-failed", error.message) };
    }
    return { ok: true, value: { written: text.length } };
  }

  /**
   * Verify that the target session itself is alive, has a known input state,
   * and has no unsubmitted draft. Other PTYs on the shared connection (agent
   * shells, other conversations, or unowned tabs) are separate channels and
   * must not block actions targeting an explicit sessionId.
   */
  checkInteractiveReady(sessionId) {
    const session = this.sessions.get(sessionId);
    const conn = session && this.connections.get(session.connectionId);
    if (!session || !conn || conn.dead || conn.closing || session.exited !== null || !session.stream) {
      return { code: "terminal-not-ready", message: t("当前终端已退出或连接已断开，请重新打开终端后再试") };
    }
    if (session.inputKnown !== true) {
      return { code: "terminal-not-ready", message: t("终端输入状态待确认（如刚使用过方向键、补全或控制序列），请先按一次回车或 Ctrl+C 后再试") };
    }
    if (session.inputLine !== "") {
      return { code: "terminal-not-ready", message: t("终端存在未提交的输入草稿，请清空后再试") };
    }
    if (session.shellIntegration?.commandRunning || session.shellIntegration?.alternateScreen) {
      return { code: "terminal-busy", message: t("当前终端正在运行前台程序，请结束后重试") };
    }
    return null;
  }

  /** Explicit UI action on the selected PTY, independent of other sessions' directories. */
  async changeDirectory(request) {
    if (typeof request.path !== "string" || !request.path.startsWith("/") || /[\x00-\x1f\x7f]/.test(request.path)) {
      return { ok: false, error: fail("bad-path", t("目录必须是绝对路径，且不能包含控制字符")) };
    }
    try {
      const quoted = "'" + request.path.replace(/'/g, "'\\''") + "'";
      return await writeInteractiveLine(this, request.sessionId, {
        probeCommand: ":",
        unsupportedMessage: t("无法确认此 shell 的空闲状态，请在终端手动切换目录"),
        makeLine: () => `cd -- ${quoted}`
      });
    } catch (error) {
      return { ok: false, error: fail("cd-failed", error.message) };
    }
  }

  /**
   * Install the OSC 133 markers in the session's shell (bash/zsh): the prompt
   * and each command's end are announced with an exit code and a cwd report,
   * which is what readTerminalContext surfaces as `shell`. Ask for the shell
   * family in the same probe so the final input check covers both operations.
   */
  async enableShellIntegration(request) {
    const session = this.sessions.get(request.sessionId);
    if (session && this.pinnedTarget() !== undefined) {
      const selected = this.resolveConnection(session.connectionId);
      if (!selected.ok) return selected;
    }
    try {
      const written = await writeInteractiveLine(this, request.sessionId, {
        probeCommand: SHELL_FAMILY_PROBE,
        unsupportedMessage: t("无法确认此 shell 的空闲状态，请在终端手动启用"),
        makeLine: stdout => shellIntegrationCommand(parseShellFamilyProbe(stdout))
      });
      if (!written.ok) return written;
      return { ok: true, value: { sessionId: session.id, enabled: true } };
    } catch (error) {
      return { ok: false, error: fail("shell-integration-failed", error.message) };
    }
  }

  async read(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions.get(request.sessionId);
      if (exit !== void 0) return { ok: true, value: { data: "", exit } };
      return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    }
    // Cursor readers share the append-only journal. This keeps stream-to-poll
    // fallback exact and lets multiple panes observe the same bytes without
    // competing for a destructive buffer. `attach: true` performs a bounded
    // cold attach (matching terminalStream) so initial polls never drain or
    // blow past MCP payload limits on long-lived sessions.
    if (request.after !== undefined || request.attach === true) {
      const journal = this.terminalOutput(session);
      let cursor = request.after;
      let initial;
      if (cursor === undefined) {
        const window = journal.readWindow(undefined, this.config.streamAttachTailBytes);
        cursor = window.nextOffset;
        initial = { data: window.data, startOffset: window.offset, offset: window.nextOffset };
      } else {
        initial = journal.read(cursor);
      }
      if (initial.data !== "" || session.exited !== null) {
        return { ok: true, value: { ...initial, data: encodeData(initial.data), exit: session.exited } };
      }
      const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = session.waiters.indexOf(waiter);
          if (index >= 0) session.waiters.splice(index, 1);
          const item = journal.read(cursor);
          resolve({ ok: true, value: { ...item, data: encodeData(item.data), exit: session.exited } });
        };
        const timer = setTimeout(finish, timeoutMs);
        const waiter = { resolve: finish, timer, cursor: true };
        session.waiters.push(waiter);
      });
    }
    if (session.exited !== null) {
      return { ok: true, value: { data: this.drain(session), exit: session.exited } };
    }
    const pending = this.drain(session);
    if (pending !== "") {
      return { ok: true, value: { data: pending, exit: null } };
    }
    const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = session.waiters.indexOf(waiter);
        if (index >= 0) session.waiters.splice(index, 1);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: true, value: { data: this.drain(session), exit: null } });
      }, timeoutMs);
      const waiter = { resolve: finish, timer };
      session.waiters.push(waiter);
    });
  }

  listTerminalContexts() {
    const pinned = this.pinnedTarget();
    const sessions = [];
    for (const session of this.sessions.values()) {
      if (pinned !== undefined && session.connectionId !== pinned) continue;
      const connection = this.connections.get(session.connectionId);
      if (!connection) continue;
      const history = this.terminalContextHistory(session);
      const item = { sessionId: session.id, connectionId: session.connectionId, host: connection.host, port: connection.port, openedAt: session.openedAt, openedBy: session.openedBy ?? "panel", alive: session.exited === null && session.stream !== null, historyStart: history.start, historyEnd: history.end };
      if (connection.name !== undefined) item.name = connection.name;
      sessions.push(item);
    }
    return { ok: true, value: { sessions } };
  }

  readTerminalContext(request) {
    const session = this.sessions.get(request.sessionId);
    if (!session) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (this.pinnedTarget() !== undefined) {
      const selected = this.resolveConnection(session.connectionId);
      if (!selected.ok) return selected;
    }
    const maxBytes = request.maxBytes ?? 24 * 1024;
    const history = this.terminalContextHistory(session);
    const relativeAfter = request.after === undefined ? undefined : request.after - history.start;
    const window = history.journal.readWindow(relativeAfter, maxBytes);
    return { ok: true, value: { sessionId: session.id, ...window, historyStart: history.start, historyEnd: history.end, offset: history.start + window.offset, nextOffset: history.start + window.nextOffset, alive: session.exited === null && session.stream !== null, exit: session.exited, redacted: history.redacted, shell: session.shellIntegration?.snapshot() ?? null } };
  }

  terminalContextHistory(session) {
    const raw = this.terminalOutput(session).read();
    const safe = redactForModel(raw.data);
    const journal = createTerminalOutput(safe.text, Number.MAX_SAFE_INTEGER);
    return { journal, start: raw.startOffset, end: raw.startOffset + safe.text.length, redacted: safe.redacted };
  }

  /**
   * Stream-push terminal output (typert mode:'stream', WebSocket mux carrier).
   * Each yielded item reuses the read() envelope so the client render path is
   * identical to polling; items are validated by the gateway against the
   * descriptor's strict result codec. Ends when the session exits or the
   * caller's AbortSignal fires — the client falls back to 300ms polling if the
   * stream can't be opened or breaks.
   *
   * A cold attach replays a bounded tail. A resume with an explicit cursor
   * keeps the existing journal semantics. Both send bounded UTF-8 chunks.
   */
  async *terminalStream(request, signal) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions?.get(request.sessionId);
      yield exit ? { ok: true, value: { data: "", exit } } : { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
      return;
    }
    const journal = this.terminalOutput(session);
    const listener = { wake: null, timer: null };
    session.streamListeners ??= new Set();
    session.streamListeners.add(listener);
    let cursor = request.after;
    const abort = () => listener.wake?.();
    signal?.addEventListener("abort", abort);
    try {
      let heartbeatFired = false;
      while (!signal?.aborted) {
        const window = cursor === undefined ? journal.readWindow(undefined, this.config.streamAttachTailBytes) : null;
        const item = window === null ? journal.read(cursor) : {
          data: window.data,
          startOffset: window.offset,
          offset: window.nextOffset
        };
        const exit = session.exited;
        cursor = item.offset;
        if (item.data !== "") {
          for (const part of streamChunks(item.data, item.startOffset, this.config.streamChunkBytes)) {
            if (signal?.aborted) return;
            yield {
              ok: true,
              value: {
                ...part,
                data: encodeData(part.data),
                exit: part.offset === item.offset ? exit : null
              }
            };
          }
        } else if (exit !== null || heartbeatFired) {
          yield { ok: true, value: { ...item, exit } };
        }
        if (exit !== null || signal?.aborted) return;
        // Output can arrive while suspended at yield. Do not sleep over it.
        if (journal.read(cursor).data !== "") continue;
        heartbeatFired = false;
        await new Promise((resolve) => {
          listener.wake = resolve;
          listener.timer = setTimeout(() => {
            heartbeatFired = true;
            resolve();
          }, this.config.streamHeartbeatMs);
        });
        listener.wake = null;
        clearTimeout(listener.timer);
        listener.timer = null;
      }
    } finally {
      clearTimeout(listener.timer);
      session.streamListeners.delete(listener);
      signal?.removeEventListener("abort", abort);
      // History belongs to the session, not its readers. No per-reader
      // copyback: simultaneous cancellations cannot duplicate output.
    }
  }

  terminalOutput(session) {
    session.outputJournal ??= createTerminalOutput(session.buffer ?? "", this.config.maxBufferBytes);
    return session.outputJournal;
  }

  async resize(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.stream === null || session.exited !== null) return { ok: false, error: fail("exited", `session "${request.sessionId}" is not alive`) };
    try {
      session.stream.setWindow(request.rows, request.cols);
    } catch (error) {
      return { ok: false, error: fail("resize-failed", error.message) };
    }
    session.cols = request.cols;
    session.rows = request.rows;
    return { ok: true, value: { cols: request.cols, rows: request.rows } };
  }

  async closeSession(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    this.sessions.delete(request.sessionId);
    const conn = this.connections.get(session.connectionId);
    if (conn) conn.sessions.delete(request.sessionId);
    if (session.exited === null && session.stream !== null) {
      this.recordExit(session, { code: 0, reason: "operator-close" });
      try { session.stream.end(); } catch {}
    }
    this.rememberExit(request.sessionId, session.exited ?? { code: 0 });
    return { ok: true, value: { closed: true } };
  }

  appendSessionOutput(session, text, { capture = true, observePrompt = true } = {}) {
    this.terminalOutput(session).append(text);
    // Recording must never influence the session: a broken log is swallowed.
    try {
      const store = this.sessionLogStore();
      if (store !== null && session.logMeta !== undefined) {
        if (!store.has(session.id)) void store.begin(session.logMeta).catch(() => {});
        store.append(session.id, text);
      }
    } catch { /* keep the session alive */ }
    // Legacy poll readers retain their independent destructive buffer.
    session.buffer = tailCapped((session.buffer ?? "") + text, this.config.maxBufferBytes);
    if (capture) {
      const captured = session.captureBuffer ?? "";
      if (Buffer.byteLength(captured, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.captureHasDropped = true;
      }
      session.captureBuffer = tailCapped(captured + text, this.config.maxCaptureBytes);
      const pending = session.capturePendingBuffer ?? "";
      if (Buffer.byteLength(pending, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.capturePendingTruncated = true;
      }
      session.capturePendingBuffer = tailCapped(pending + text, this.config.maxCaptureBytes);
    }
    if (observePrompt) {
      // Mirrored ssh_exec output is not a state change on this PTY.
      try { session.shellIntegration?.feed(text); } catch { /* ignore malformed markers */ }
      const prompt = promptFromTerminalData(text);
      if (prompt !== null) session.lastPrompt = prompt;
    }
    this.wakeWaiters(session, null);
    this.notifyStreamListeners(session, text);
  }

  fallbackPrompt(connection) {
    return `${connection.username}@${connection.host}:~${connection.username === "root" ? "#" : "$"} `;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  recordExit(session, exit) {
    if (session.exited !== null) return;
    session.exited = exit;
    if (exit?.reason) this.log(`SSH terminal ended: connection=${session.connectionId}, session=${session.id}, reason=${exit.reason}, code=${exit.code}`);
    try { void this.sessionLogStore()?.end(session.id, { exitCode: exit?.code ?? null, reason: exit?.reason }).catch(() => {}); } catch { /* best-effort */ }
    // A naturally-exited shell must no longer count as an open terminal:
    // drop it from the connection's live-session set so list() reports only
    // live PTYs and the panel can offer to open a fresh one on that tab.
    if (session.connectionId !== undefined) {
      const conn = this.connections.get(session.connectionId);
      if (conn !== undefined) conn.sessions.delete(session.id);
    }
    this.wakeWaiters(session, exit);
    this.notifyStreamListeners(session, "");
  }

  rememberExit(id, exit) {
    if (this.exitedSessions.size >= MAX_EXIT_TOMBSTONES) {
      const oldest = this.exitedSessions.keys().next().value;
      if (oldest !== void 0) this.exitedSessions.delete(oldest);
    }
    this.exitedSessions.set(id, exit);
  }

  wakeWaiters(session, exit) {
    if (session.waiters.length === 0) return;
    const cursorWaiters = session.waiters.filter((waiter) => waiter.cursor);
    session.waiters = session.waiters.filter((waiter) => !waiter.cursor);
    for (const waiter of cursorWaiters) waiter.resolve();
    if (session.waiters.length === 0) return;
    session.waiters.shift().resolve({
      ok: true,
      value: { data: this.drain(session), exit }
    });
    if (exit !== null) {
      for (const rest of session.waiters.splice(0)) {
        rest.resolve({ ok: true, value: { data: "", exit } });
      }
    }
  }

  /** Feed appended output to stream-push consumers; every listener sees every item. */
  notifyStreamListeners(session, _text) {
    if (session.streamListeners === undefined) return;
    for (const listener of session.streamListeners) {
      listener.wake?.();
    }
  }

  drain(session) {
    const pending = session.buffer;
    session.buffer = "";
    return encodeData(pending);
  }
}
