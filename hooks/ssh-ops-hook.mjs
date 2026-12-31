#!/usr/bin/env node
/**
 * Antigravity lifecycle hook for agy-ssh-ops conversation target pinning.
 *
 * Bridges Antigravity's native `conversationId` (supplied via hook stdin) with
 * the ssh-ops MCP Server and MCP App UI through `${PLUGIN_DATA}`:
 * - SessionStart / PreInvocation: tracks active conversations for the UI and
 *   announces pin changes to the model once per change (idempotent).
 * - PreToolUse: injects `_conversation_id` into `ssh_ops_open_terminal` and
 *   enforces conversation-pinned SSH targets on all ssh-ops MCP tool calls.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const MCP_SERVER_NAME = "ssh-ops_ssh-ops";
const DIRECT_TOOL_PREFIX = "mcp_ssh-ops_ssh-ops_";
const MAX_CONVERSATIONS = 30;

const CONNECTION_TARGET_TOOLS = new Set([
  "ssh_exec",
  "ssh_read",
  "ssh_write",
  "ssh_disconnect",
  "sftp_list",
  "sftp_read",
  "sftp_write",
  "sftp_mkdir",
  "sftp_delete",
  "sftp_rename",
  "sftp_upload_file",
  "sftp_upload_dir",
  "sftp_download_dir",
  "tunnel_start",
  "tunnel_list",
  "tunnel_stop"
]);

const CONNECT_NEW_TOOLS = new Set([
  "ssh_connect",
  "ssh_connect_profile"
]);

const CONVERSATION_AWARE_TOOLS = new Set([
  "ssh_list",
  "ssh_terminal_sessions",
  "ssh_terminal_context",
  "ssh_shell_integration",
  "db_connect",
  "db_list_connections",
  "db_query",
  "db_execute",
  "db_list_tables",
  "db_describe_table",
  "db_preview",
  "db_explain",
  "db_export",
  "db_tx_begin",
  "db_tx_execute",
  "db_tx_commit",
  "db_tx_rollback",
  "db_run",
  "db_disconnect"
]);

function getDataDir() {
  const envDir = process.env.PLUGIN_DATA;
  if (typeof envDir === "string" && envDir.trim().length > 0) return envDir.trim();
  return join(homedir(), ".agy-ssh-ops");
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  try {
    const dir = join(filePath, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, filePath);
    try { chmodSync(filePath, 0o600); } catch {}
  } catch {}
}

async function withFileLock(lockPath, fn, { retries = 5, retryDelayMs = 15, staleMs = 5000 } = {}) {
  const dir = join(lockPath, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd = -1;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") return;
      // Clear stale lock files left behind by a crashed hook process.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (attempt < retries) {
        await sleep(retryDelayMs * (attempt + 1));
      }
    }
  }
  if (fd < 0) return;
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

async function recordConversation(dataDir, payload) {
  const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";
  if (!conversationId) return "";

  const filePath = join(dataDir, "conversations.json");
  const lockPath = `${filePath}.lock`;
  await withFileLock(lockPath, () => {
    const prev = readJsonSafe(filePath);
    const prevList = Array.isArray(prev?.conversations) ? prev.conversations : [];
    const existing = prevList.find((item) => item?.conversationId === conversationId);

    const rawPrompt = typeof payload.lastUserInput === "string" ? payload.lastUserInput.trim().replace(/\s+/g, " ") : "";
    const title = rawPrompt ? rawPrompt.slice(0, 60) : (existing?.title ?? "");
    const workspacePath = Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string"
      ? payload.workspacePaths[0]
      : (existing?.workspacePath ?? "");

    const entry = {
      conversationId,
      title,
      workspacePath,
      updatedAt: new Date().toISOString()
    };

    const merged = [
      entry,
      ...prevList.filter((item) => item?.conversationId && item.conversationId !== conversationId)
    ].slice(0, MAX_CONVERSATIONS);

    atomicWriteJson(filePath, {
      version: 1,
      latestConversationId: conversationId,
      conversations: merged
    });
  }).catch(() => {}); // History is optional. Always keep the ID for pin enforcement.

  return conversationId;
}

function readPinnedTarget(dataDir, conversationId) {
  if (!conversationId) return undefined;
  const settingsPath = join(dataDir, "storage", "ssh_ops_settings.json");
  const data = readJsonSafe(settingsPath);
  const targets = data?.tables?.settings?.main?.conversationTargets;
  if (targets && typeof targets === "object" && Object.hasOwn(targets, conversationId)) {
    const val = targets[conversationId];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function handlePreInvocation(dataDir, payload, conversationId) {
  if (!conversationId) return {};
  if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) {
    return {};
  }

  const pinnedId = readPinnedTarget(dataDir, conversationId) ?? null;
  const statePath = join(dataDir, "hook-state.json");
  const state = readJsonSafe(statePath) ?? { injected: {} };
  const injected = state && typeof state.injected === "object" && state.injected !== null ? state.injected : {};
  const previous = Object.hasOwn(injected, conversationId) ? injected[conversationId] : null;

  if (previous === pinnedId) {
    return {};
  }

  if (pinnedId === null) {
    delete injected[conversationId];
    atomicWriteJson(statePath, { injected });
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage: "[ssh-ops] This conversation's SSH target pin has been cleared. Use ssh_list to inspect active servers."
        }
      }]
    };
  }

  injected[conversationId] = pinnedId;
  atomicWriteJson(statePath, { injected });
  return {
    injectSteps: [{
      systemMessage: {
        systemMessage: `[ssh-ops] This conversation is pinned to SSH connection "${pinnedId}". All SSH/SFTP/tunnel actions must target this connection; do not open or switch to other servers until the operator unpins it in the SSH Terminal panel.`
      }
    }]
  };
}

function extractMcpToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return null;
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};

  if (name === "call_mcp_tool") {
    const serverName = args.ServerName ?? args.serverName;
    if (serverName !== MCP_SERVER_NAME) return null;
    const mcpToolName = args.ToolName ?? args.toolName;
    if (typeof mcpToolName !== "string" || !mcpToolName) return null;
    const argsKey = Object.hasOwn(args, "Arguments") ? "Arguments" : "arguments";
    const mcpArgs = args[argsKey] && typeof args[argsKey] === "object" ? args[argsKey] : {};
    return {
      mode: "call_mcp_tool",
      argsKey,
      mcpToolName,
      mcpArgs
    };
  }

  if (name.startsWith(DIRECT_TOOL_PREFIX)) {
    return {
      mode: "direct",
      mcpToolName: name.slice(DIRECT_TOOL_PREFIX.length),
      mcpArgs: args
    };
  }

  return null;
}

function buildOverwrite(extracted, nextMcpArgs) {
  if (extracted.mode === "call_mcp_tool") {
    return {
      decision: "allow",
      overwrite: {
        [extracted.argsKey]: nextMcpArgs
      }
    };
  }
  return {
    decision: "allow",
    overwrite: nextMcpArgs
  };
}

function handlePreToolUse(dataDir, payload, conversationId) {
  if (!conversationId) return {};
  const extracted = extractMcpToolCall(payload.toolCall);
  if (!extracted) return {};

  const { mcpToolName, mcpArgs } = extracted;

  // Always inject conversationId when opening the side pane terminal so PanelApp binds accurately.
  if (mcpToolName === "ssh_ops_open_terminal") {
    return buildOverwrite(extracted, {
      ...mcpArgs,
      _conversation_id: conversationId
    });
  }

  const pinnedId = readPinnedTarget(dataDir, conversationId);
  if (!pinnedId) {
    // Even without a conversation pin, propagate conversationId so the host
    // routes ssh_exec echo, ssh_write, and ssh_read to this conversation's own
    // PTY session instead of broadcasting across unrelated windows.
    if (CONNECTION_TARGET_TOOLS.has(mcpToolName) || CONVERSATION_AWARE_TOOLS.has(mcpToolName) || mcpToolName === "db_connect") {
      return buildOverwrite(extracted, {
        ...mcpArgs,
        _conversation_id: conversationId
      });
    }
    return {};
  }

  // Enforce conversation pin: refuse opening new connections while pinned.
  if (CONNECT_NEW_TOOLS.has(mcpToolName)) {
    return {
      decision: "deny",
      reason: `请先在 SSH 终端取消此对话的目标固定（当前固定：${pinnedId}），再建立其他连接。`
    };
  }

  // Enforce conversation pin on connection-targeted SSH/SFTP/Tunnel tools.
  if (CONNECTION_TARGET_TOOLS.has(mcpToolName)) {
    const requested = typeof mcpArgs.connection_id === "string" && mcpArgs.connection_id.length > 0
      ? mcpArgs.connection_id
      : undefined;
    if (requested && requested !== pinnedId) {
      return {
        decision: "deny",
        reason: `此对话已固定 SSH 目标（${pinnedId}），不允许操作其他连接（${requested}）。请先在 SSH 终端取消固定。`
      };
    }
    return buildOverwrite(extracted, {
      ...mcpArgs,
      connection_id: pinnedId,
      _conversation_id: conversationId
    });
  }

  // Enforce conversation pin on db_connect when explicit ssh_connection_id conflicts.
  if (mcpToolName === "db_connect") {
    const requestedSsh = typeof mcpArgs.ssh_connection_id === "string" && mcpArgs.ssh_connection_id.length > 0
      ? mcpArgs.ssh_connection_id
      : undefined;
    if (requestedSsh && requestedSsh !== pinnedId) {
      return {
        decision: "deny",
        reason: `此对话已固定 SSH 目标（${pinnedId}），不能通过其他 SSH 连接（${requestedSsh}）隧道连接数据库。`
      };
    }
    return buildOverwrite(extracted, {
      ...mcpArgs,
      _conversation_id: conversationId
    });
  }

  if (CONVERSATION_AWARE_TOOLS.has(mcpToolName)) {
    return buildOverwrite(extracted, {
      ...mcpArgs,
      _conversation_id: conversationId
    });
  }

  return {};
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  let payload = {};
  if (raw.trim()) {
    try { payload = JSON.parse(raw); } catch { payload = {}; }
  }

  const dataDir = getDataDir();
  const conversationId = await recordConversation(dataDir, payload);
  const event = payload.hookEventName;

  let output = {};
  if (event === "PreInvocation") {
    output = handlePreInvocation(dataDir, payload, conversationId);
  } else if (event === "PreToolUse") {
    output = handlePreToolUse(dataDir, payload, conversationId);
  } else {
    output = {};
  }

  process.stdout.write(JSON.stringify(output));
}

main().catch(() => {
  process.stdout.write("{}");
});
