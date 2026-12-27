/**
 * Fail-closed operator approval gate for agy-ssh-ops MCP Server.
 *
 * Implements the `approval` service expected by `src/tools/*` pre-execute hooks
 * (`ssh_exec`, `sftp_delete`, `ssh_terminal_context`, `ssh_session_log_*`).
 *
 * Security property:
 * - Decisions (`approve` / `reject`) are ONLY reachable through the
 *   `visibility: ["app"]` MCP tool (`ssh_ops_ui_approval`), which the LLM can
 *   neither see nor invoke.
 * - Pending approvals expire automatically after `ttlMs` (fail-closed).
 */
import { randomUUID } from "node:crypto";

export const DEFAULT_APPROVAL_TTL_MS = 120_000;

export class OperatorApprovalGate {
  /**
   * @param {{ ttlMs?: number }} [options]
   */
  constructor({ ttlMs = DEFAULT_APPROVAL_TTL_MS } = {}) {
    this.ttlMs = ttlMs;
    /** approvalId -> { id, toolName, callId, reason, createdAt, expiresAt, finish, timer } */
    this.pending = new Map();
  }

  /**
   * Called by `askOperatorApproval` or `{ kind: "ask" }` pre-execute results.
   * Suspends until the operator decides in the MCP App UI, the caller aborts,
   * or the TTL expires.
   *
   * @returns {Promise<"allowed-once"|"rejected"|"cancelled"|"unavailable">}
   */
  request({ toolName, callId, reason, signal } = {}) {
    if (signal?.aborted) {
      return Promise.resolve("cancelled");
    }
    const id = randomUUID();
    const now = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve(outcome);
      };

      const onAbort = () => finish("cancelled");
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => finish("cancelled"), this.ttlMs);
      timer.unref?.();

      this.pending.set(id, {
        id,
        toolName: String(toolName ?? ""),
        callId: String(callId ?? ""),
        reason: String(reason ?? ""),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.ttlMs).toISOString(),
        timer,
        finish
      });
    });
  }

  /** Snapshot of currently pending approvals for the UI banner. */
  list() {
    const out = [];
    for (const item of this.pending.values()) {
      out.push({
        id: item.id,
        toolName: item.toolName,
        callId: item.callId,
        reason: item.reason,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt
      });
    }
    return out;
  }

  /**
   * Operator decision invoked strictly from the app-only tool.
   * @param {string} id
   * @param {"allow"|"reject"} decision
   */
  decide(id, decision) {
    const entry = this.pending.get(id);
    if (!entry) {
      return { ok: false, error: { code: "no-approval", message: `Approval "${id}" not found or expired` } };
    }
    const outcome = decision === "allow" ? "allowed-once" : "rejected";
    entry.finish(outcome);
    return { ok: true, value: { id, outcome } };
  }

  dispose() {
    for (const entry of [...this.pending.values()]) {
      entry.finish("cancelled");
    }
    this.pending.clear();
  }
}
