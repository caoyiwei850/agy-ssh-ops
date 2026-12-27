/** Transport loss, session teardown and reconnection. */
import { noConnectionGuidance } from "../agent-connect.js";
import { fail } from "../envelope.js";
import { RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS, RECONNECT_WAIT_MS } from "./shared.js";

export class ConnectionLifecycleMethods {
  async disconnect(request) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    // Explicit disconnect: never auto-reconnect, and stop any in-flight one.
    conn.closing = true;
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    for (const waiter of conn.reconnectWaiters.splice(0)) waiter(false);
    for (const sessionId of [...conn.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.sessions.delete(sessionId);
        if (session.exited === null && session.stream !== null) {
          this.recordExit(session, { code: 0, reason: "operator-close" });
          try { session.stream.end(); } catch {}
        }
        this.rememberExit(sessionId, session.exited ?? { code: 0 });
      }
    }
    conn.sessions.clear();
    await this.browserTransfers.close(conn);
    this.closeConnectionTunnels(conn);
    this.connections.delete(request.connectionId);
    if (this.activeConnectionId === request.connectionId) {
      this.activeConnectionId = null;
    }
    try { conn.client.end(); } catch {}
    // A disconnect during the proxy handshake has no ssh2 client to end yet.
    try { conn.pendingSocket?.destroy?.(); } catch {}
    conn.pendingSocket = undefined;
    for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
    conn.hops = [];
    return { ok: true, value: { disconnected: true } };
  }

  attachTransportHandlers(record) {
    const client = record.client;
    client.on("error", (error) => this.handleTransportLoss(record, client, error));
    client.on("close", () => this.handleTransportLoss(record, client, null));
  }

  /**
   * Stop every listener routed through this SSH connection. Closing a
   * net.Server stops accepting new connections without touching sockets
   * already piped to channels (those die with the SSH client); remote-forward
   * tunnels have no listener — the server side dies with the transport — so
   * only the tcp-connection bridge is detached. DB tunnel listeners live in
   * DbOpsManager rather than conn.tunnels and need the same lifecycle.
   */
  closeConnectionTunnels(conn) {
    for (const tunnel of conn.tunnels.values()) {
      tunnel.active = false;
      if (tunnel.bridgeInfo?.bridge) {
        try { conn.client?.removeListener("tcp connection", tunnel.bridgeInfo.bridge); } catch {}
      }
      if (tunnel.server) {
        try { tunnel.server.close(() => {}); } catch {}
        // A server-level error during/after close must not find zero
        // listeners — that throws and kills the host (#32).
        try { tunnel.server.on("error", () => {}); } catch {}
      }
    }
    conn.tunnels.clear();
    try { this.dbOps?.closeForSshConnection?.(conn.id); } catch {}
  }

  /**
   * The transport died under us (idle NAT drop, network blip, server reset).
   * Mark the record dead, retire its shell sessions and SFTP channel, then
   * schedule a transparent reconnect so later operations self-heal instead of
   * forcing a brand-new session every time.
   */
  handleTransportLoss(record, client, error) {
    if (record.closing || record.client !== client || record.dead) return;
    record.dead = true;
    void this.browserTransfers.close(record);
    const transportCode = typeof error?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code
      : error?.level === "client-timeout" ? "timeout" : error ? "error" : "close";
    this.log(`SSH transport lost: connection=${record.id}, reason=${transportCode}, sessions=${record.sessions.size}`);
    // A session-scoped tier switch is memory-only by design and must not
    // outlive the transport it was made on. The self-healing reconnect below
    // reuses this very record, so clearing it here is what makes the panel's
    // "断开或重连后恢复资源/全局设置" promise true instead of leaving a
    // forgotten allowAll in force after a network blip.
    record.execPolicyOverride = undefined;
    record.sftp = null;
    for (const sessionId of [...record.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.recordExit(session, { code: 1, reason: "transport-lost" });
        session.stream = null;
        this.rememberExit(sessionId, session.exited);
      }
      this.sessions.delete(sessionId);
    }
    record.sessions.clear();
    this.closeConnectionTunnels(record);
    this.scheduleReconnect(record);
  }

  /** Auto-reconnect a dead record with capped exponential backoff. */
  scheduleReconnect(record) {
    if (record.closing || !record.dead || record.reconnectTimer !== null) return;
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** Math.min(record.reconnectAttempts, 5)
    );
    record.reconnectAttempts += 1;
    record.reconnectTimer = setTimeout(async () => {
      try {
        record.reconnectTimer = null;
        if (record.closing || !record.dead) return;
        const connected = await this.connectClient(record, 0);
        if (!connected.ok) {
          // A host-key mismatch/unseen must NOT trigger a reconnect storm against
          // a possibly re-provisioned or impersonated server: stop retrying and
          // let the operator decide (forget the key or investigate).
          const code = connected.error?.code;
          // Permanent failures must not be retried forever. host-key problems
          // were already here; the proxy codes join them because a rejected
          // credential or a policy refusal will be rejected again — retrying it
          // every 30s is exactly the lockout risk the design warns about.
          if (code === "host-key-mismatch" || code === "host-key-unseen" || code === "host-key-error"
            || code === "route-changed" || code === "proxy-auth" || code === "proxy-refused" || code === "connect-cancelled") {
            for (const waiter of record.reconnectWaiters.splice(0)) waiter(false);
            return;
          }
          this.scheduleReconnect(record);
          return;
        }
        this.attachTransportHandlers(record);
        this.log(`SSH transport restored: connection=${record.id}`);
        for (const tunnel of record.tunnels.values()) {
          if (tunnel.kind === "remote" && tunnel.bridgeInfo?.bridge) {
            record.client.prependListener("tcp connection", tunnel.bridgeInfo.bridge);
          }
          tunnel.active = true;
        }
        const waiters = record.reconnectWaiters.splice(0);
        for (const waiter of waiters) waiter(true);
      } catch (error) {
        // Timer callbacks have no caller to observe a rejection. Stop retries
        // on unexpected failures, including failures in Cordis service proxies.
        record.dead = true;
        try { record.client?.end(); } catch {}
        for (const hop of record.hops ?? []) { try { hop.end(); } catch {} }
        record.hops = [];
        for (const waiter of record.reconnectWaiters.splice(0)) { try { waiter(false); } catch {} }
        try { console.warn("[dsh-ssh-ops] Automatic reconnect stopped after an unexpected error:", error); } catch {}
      }
    }, delay);
  }

  /**
   * Wait until the record's transport is usable. If it is dead, waits for the
   * in-flight reconnect (bounded). Resolves false only when the connection was
   * explicitly closed or reconnect did not complete in time.
   */
  ensureAlive(record, timeoutMs = RECONNECT_WAIT_MS) {
    if (record.closing) return Promise.resolve(false);
    if (!record.dead) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = (alive) => {
        clearTimeout(timer);
        resolve(alive);
      };
      const timer = setTimeout(() => {
        const index = record.reconnectWaiters.indexOf(waiter);
        if (index !== -1) record.reconnectWaiters.splice(index, 1);
        resolve(false);
      }, timeoutMs);
      record.reconnectWaiters.push(waiter);
    });
  }
}
