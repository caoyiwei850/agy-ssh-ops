/** Command approval, reversible delete routing and interactive input policy. */
import { assessShellCommand, CATEGORY_DELETE_FILES } from "../safety.js";
import { buildTrashCommand, parseSimpleDeleteCommand } from "../trash.js";
import { processTerminalInput } from "../terminal-input.js";
import { POLICY_NOTICE_PREFIX } from "../policy-messages.js";
import { t } from "../i18n/core.js";

export class ExecPolicyMethods {
  /** Only a matching, single-use operator decision can authorize a blocked command. */
  authorizeExec(connectionId, command, approvalToken) {
    const policy = this.resolveExecPolicy(connectionId);
    const decision = assessShellCommand(command, policy);
    if (decision.ok) return {};
    if (approvalToken === undefined || !this.consumeOperatorApproval(approvalToken, connectionId, command)) {
      return this.blockedExecResult(connectionId, command, t(decision.category ?? decision.reason), policy);
    }
    if (decision.category === CATEGORY_DELETE_FILES) {
      const parsed = parseSimpleDeleteCommand(command);
      if (parsed) return { trashScript: buildTrashCommand(parsed.targets) };
    }
    return {};
  }

  /**
   * Build the ssh_exec result for a blocked destructive command that carried
   * no valid operator approval voucher. Since the ask flow replaced the
   * confirmation cards this is a pure deny path — nothing is queued anywhere;
   * the agent is expected to stop retrying and let the operator act.
   */
  blockedExecResult(connectionId, command, reason, policy = null) {
    const now = new Date().toISOString();
    return {
      blocked: true,
      value: {
        exitCode: null,
        stdout: "",
        stderr: "",
        cwd: null,
        commandId: "(blocked)",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        truncated: false,
        timedOut: false,
        blocked: true,
        reason,
        command,
        // The tier that produced this rejection, so the agent can tell the
        // operator what to relax instead of retrying blindly.
        ...(policy ? { policy: policy.mode, policySource: policy.source } : {})
      }
    };
  }

  /** Add a local policy notice to the same buffer rendered by the terminal. */
  appendTerminalNotice(session, message) {
    this.appendSessionOutput(session, `\r\n\x1b[33m${t(POLICY_NOTICE_PREFIX)} ${message}\x1b[0m\r\n`);
  }

  /**
   * Preserve normal terminal editing, but submit a line only after host-side
   * policy approval. A denied line is cleared with Ctrl-U before the shell can
   * execute it. History navigation and tab completion fail closed as well.
   */
  prepareTerminalInput(session, text, policy = null) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    const { forwarded, blockedReason } = processTerminalInput(session, text, (line) => assessShellCommand(line, policy ?? undefined));
    if (blockedReason !== null) this.appendTerminalNotice(session, blockedReason);
    return { forwarded, blockedReason };
  }

  /**
   * Keep the local input-line mirror in sync with raw operator input written
   * directly to the PTY (the interactive browser terminal path). The agent's
   * prepareTerminalInput() gate relies on this mirror; without syncing it
   * here, a human-typed destructive line would be invisible to the gate and a
   * later agent-driven Enter could submit it. Mirrors the per-char tracking of
   * prepareTerminalInput but never blocks or rewrites — the operator is trusted
   * on this path, only the mirror is kept honest.
   */
  updateInputMirror(session, text) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    if (typeof text !== "string") return;
    if (session.inputLine === undefined) session.inputLine = "";
    if (session.inputKnown === undefined) session.inputKnown = true;
    processTerminalInput(session, text, null);
  }
}
