import {currentPin} from './current-conversation.js';
/**
 * App-only MCP tools (`_meta.ui.visibility = ["app"]`).
 *
 * These tools are hidden from the model and callable ONLY by the MCP App UI
 * (aux_pane & global views). They carry UI RPCs, secret writes, persistent UI
 * preferences, operator approval decisions, and local-disk SFTP transfers.
 */
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { link, mkdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { browserTransferSchema, downloadArchive } from "../service/browser-transfers.js";
import { DESCRIPTORS } from "../descriptors.js";
import { credentialRef } from "../host/credentials-store.js";
import { fail, failResult } from "../envelope.js";
import { t } from "../i18n/core.js";

const APP_ONLY_META = { ui: { visibility: ["app"] } };

/** Build method -> Zod requestSchema whitelist from src/descriptors.js (excluding stream-only methods). */
const RPC_SCHEMAS = new Map();
for (const desc of DESCRIPTORS) {
  if (desc.mode === "stream") continue;
  const schema = desc.parameters?.[0]?.codec?.schema;
  RPC_SCHEMAS.set(desc.method, schema ?? null);
}

export const APP_ONLY_TOOLS = [
  {
    name: "ssh_ops_ui_rpc",
    description: "App-only RPC bridge to SshOpsService methods.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string" },
        args: { type: "object" }
      },
      required: ["method"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "ssh_ops_ui_credential",
    description: "App-only secret vault writer/deleter (secrets never enter model context).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "unset"] },
        ref: { type: "string" },
        value: { type: "string" }
      },
      required: ["action", "ref"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "ssh_ops_ui_prefs",
    description: "App-only persistent UI preference store replacing browser localStorage.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["load", "patch"] },
        set: { type: "object" },
        remove: { type: "array", items: { type: "string" } }
      },
      required: ["action"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "ssh_ops_ui_approval",
    description: "App-only operator approval channel for pending dangerous commands or sensitive reads.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "allow", "reject"] },
        id: { type: "string" }
      },
      required: ["action"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "ssh_ops_ui_local_transfer",
    description: "App-only local-disk SFTP upload/download bypassing isolated iframe size limits.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["upload", "download", "pick_save"] },
        suggestedName: { type: "string" },
        connectionId: { type: "string" },
        localPath: { type: "string" },
        remotePath: { type: "string" },
        overwrite: { type: "boolean" }
      },
      required: ["action"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "ssh_ops_ui_conversations",
    description: "App-only recent Antigravity conversations recorded by lifecycle hooks for per-conversation SSH target pinning.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: APP_ONLY_META
  }
];

function wrapAppEnvelope(envelope) {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope
  };
}

const saveScript = `on run argv
  set chosen to choose file name with prompt "SSH Ops · 保存下载文件 / Save download" default name (item 1 of argv)
  return POSIX path of chosen
end run`;

async function pickSavePath(suggestedName, { platform = process.platform, run = promisify(execFile) } = {}) {
  if (typeof suggestedName !== "string" || !suggestedName.trim() || [".", ".."].includes(suggestedName)
      || /[\\/:\x00-\x1f\x7f]/.test(suggestedName)) {
    return failResult("invalid-arguments", t("下载文件名无效"));
  }
  if (platform !== "darwin") return failResult("unsupported-platform", t("当前平台不支持打开本机保存对话框"));
  try {
    const { stdout } = await run("/usr/bin/osascript", ["-e", saveScript, "--", suggestedName], { timeout: 120000 });
    const path = stdout.replace(/\r?\n$/, "");
    if (!isAbsolute(path) || path.includes("\0")) return failResult("invalid-path", t("未获得有效的本机保存路径"));
    return { ok: true, value: { cancelled: false, path } };
  } catch (err) {
    if (String(err.code) === "-128" || /-128\b|User cancel(?:l)?ed/i.test(err.stderr || err.message)) {
      return { ok: true, value: { cancelled: true } };
    }
    return failResult("pick-save-failed", t("无法打开本机保存对话框") + (err.stderr ? " · " + err.stderr.trim() : ""));
  }
}

async function localStat(path) {
  try { return await stat(path); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
}

async function handleLocalDownload(service, { connectionId, localPath, remotePath, overwrite = false }) {
  const selected = service.resolveConnection(connectionId);
  if (!selected.ok) return selected;
  if (selected.connection.closing) return failResult("connection-lost", "Connection is closing");
  const channel = await service.requireSftp(selected.connection);
  if (!channel.ok) return channel;
  const { sftp } = channel;
  let tmpPath, archivePath;
  try {
    let archive;
    if (typeof sftp.stat === "function") {
      const pending = promisify(sftp.stat).call(sftp, remotePath);
      const attrs = await (service.sftpDeadline ? service.sftpDeadline(pending) : pending);
      archive = downloadArchive(remotePath, attrs.mode);
    }

    let targetPath = resolve(localPath);
    let existing = await localStat(targetPath);
    if (existing?.isDirectory()) {
      const name = archive?.filename ?? basename(remotePath);
      if (!name || name === "." || name === "..") return failResult("invalid-arguments", t("下载文件名无效"));
      targetPath = join(targetPath, name);
      existing = await localStat(targetPath);
    }
    if (existing && (!overwrite || !existing.isFile())) {
      return failResult("file-exists", `Local file already exists: ${targetPath}`);
    }
    await mkdir(dirname(targetPath), { recursive: true });
    if (archive) {
      archivePath = archive.path;
      await archive.pack(service, selected.connection);
    }

    const hash = createHash("sha256");
    let bytes = 0;
    const source = sftp.createReadStream(archivePath ?? remotePath);
    tmpPath = join(dirname(targetPath), `.agy-download-${randomUUID()}.part`);
    source.on("data", chunk => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    await pipeline(source, createWriteStream(tmpPath, { flags: "wx", mode: 0o600 }));
    if (overwrite) {
      await rename(tmpPath, targetPath);
      tmpPath = null;
    } else {
      // Publish exclusively if another file appeared during the transfer.
      await link(tmpPath, targetPath);
    }
    return {
      ok: true,
      value: { localPath: targetPath, remotePath, bytes, sha256: hash.digest("hex"), ...(archive ? { archive: true } : {}) }
    };
  } catch (error) {
    return failResult(error.code === "EEXIST" ? "file-exists" : "download-failed", error?.message ?? String(error));
  } finally {
    if (tmpPath) await unlink(tmpPath).catch(() => service.log?.("Could not remove local download temporary file " + tmpPath));
    if (archivePath) {
      try {
        if (service.removeSftpPartial) await service.removeSftpPartial(channel, archivePath);
        else await promisify(sftp.unlink).call(sftp, archivePath);
      } catch { service.log?.("Could not remove SFTP download temporary file " + archivePath); }
    }
  }
}

export async function handleAppOnlyTool({ name, args = {}, service, approvalGate, onToolsChanged, savePicker }) {
  if (name === "ssh_ops_ui_rpc") {
    const method = args.method;
    if (method === "currentConversation" || method === "toggleCurrentPin") {
      return wrapAppEnvelope(await currentPin(service, args));
    }
    if (method === "browserTransfer") {
      const request = browserTransferSchema.safeParse(args.args);
      if (!request.success) return wrapAppEnvelope({ ok: false, error: fail("invalid-arguments", "Invalid transfer parameters") });
      return wrapAppEnvelope(await service.browserTransfers.request(request.data));
    }
    if (typeof method !== "string" || !RPC_SCHEMAS.has(method)) {
      return wrapAppEnvelope({ ok: false, error: fail("unknown-method", `Unknown or disallowed RPC method "${method}"`) });
    }
    const fn = service[method];
    if (typeof fn !== "function") {
      return wrapAppEnvelope({ ok: false, error: fail("not-implemented", `RPC method "${method}" is not implemented`) });
    }
    const schema = RPC_SCHEMAS.get(method);
    let parsedArgs = args.args ?? {};
    if (schema) {
      const parsed = schema.safeParse(parsedArgs);
      if (!parsed.success) {
        return wrapAppEnvelope({
          ok: false,
          error: fail("invalid-arguments", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
        });
      }
      parsedArgs = parsed.data;
    }
    try {
      const trackGroups = method === "agentSettingsSave" && typeof onToolsChanged === "function";
      const prevGroups = trackGroups && JSON.stringify(service.configuredToolGroups?.() ?? {});
      const envelope = await fn.call(service, parsedArgs);
      if (trackGroups && prevGroups !== JSON.stringify(service.configuredToolGroups?.() ?? {})) {
        onToolsChanged();
      }
      return wrapAppEnvelope(envelope);
    } catch (error) {
      return wrapAppEnvelope({ ok: false, error: fail("rpc-exception", error?.message ?? String(error)) });
    }
  }

  if (name === "ssh_ops_ui_credential") {
    const ref = credentialRef(args.ref);
    if (args.action === "set") {
      const res = await service.ctx.credentials.set(ref, args.value);
      return wrapAppEnvelope(res);
    }
    if (args.action === "unset") {
      const res = await service.ctx.credentials.unset(ref);
      return wrapAppEnvelope(res);
    }
    return wrapAppEnvelope({ ok: false, error: fail("invalid-action", `Unsupported credential action "${args.action}"`) });
  }

  if (name === "ssh_ops_ui_prefs") {
    if (args.action === "load") {
      return wrapAppEnvelope(service.uiPrefsLoad());
    }
    if (args.action === "patch") {
      const res = await service.uiPrefsPatch({ set: args.set, remove: args.remove });
      return wrapAppEnvelope(res);
    }
    return wrapAppEnvelope({ ok: false, error: fail("invalid-action", `Unsupported prefs action "${args.action}"`) });
  }

  if (name === "ssh_ops_ui_approval") {
    if (args.action === "list") {
      return wrapAppEnvelope({ ok: true, value: { pending: approvalGate.list() } });
    }
    if (args.action === "allow" || args.action === "reject") {
      return wrapAppEnvelope(approvalGate.decide(args.id, args.action));
    }
    return wrapAppEnvelope({ ok: false, error: fail("invalid-action", `Unsupported approval action "${args.action}"`) });
  }

  if (name === "ssh_ops_ui_local_transfer") {
    if (args?.action === "pick_save") {
      return wrapAppEnvelope(await pickSavePath(args.suggestedName, savePicker));
    }
    if (!["upload", "download"].includes(args?.action)
        || [args.connectionId, args.localPath, args.remotePath].some(v => typeof v !== "string" || !v.trim() || v.includes("\0"))
        || !isAbsolute(args.localPath) || (args.overwrite !== undefined && typeof args.overwrite !== "boolean")) {
      return wrapAppEnvelope(failResult("invalid-arguments", "Expected upload/download, connectionId, absolute localPath, remotePath and optional boolean overwrite"));
    }
    if (args.action === "upload") {
      const res = await service.sftpUploadLocalFile({
        connectionId: args.connectionId,
        localPath: args.localPath,
        remotePath: args.remotePath,
        overwrite: args.overwrite === true
      });
      return wrapAppEnvelope(res);
    }
    return wrapAppEnvelope(await handleLocalDownload(service, args));
  }

  if (name === "ssh_ops_ui_conversations") {
    const dataDir = service.ctx?.dataDir;
    const convPath = dataDir ? join(dataDir, "conversations.json") : null;
    let latestConversationId = null;
    let conversations = [];
    if (convPath && existsSync(convPath)) {
      try {
        const parsed = JSON.parse(readFileSync(convPath, "utf8"));
        if (typeof parsed?.latestConversationId === "string" && parsed.latestConversationId.length > 0) {
          latestConversationId = parsed.latestConversationId;
        }
        if (Array.isArray(parsed?.conversations)) {
          conversations = parsed.conversations
            .filter((item) => typeof item?.conversationId === "string" && item.conversationId.length > 0)
            .map((item) => ({
              conversationId: item.conversationId,
              title: typeof item.title === "string" ? item.title : "",
              workspacePath: typeof item.workspacePath === "string" ? item.workspacePath : "",
              updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
              pinnedConnectionId: service.pinnedTarget(item.conversationId) ?? null
            }));
        }
      } catch {}
    }
    return wrapAppEnvelope({
      ok: true,
      value: {
        latestConversationId,
        conversations
      }
    });
  }

  return null;
}

export function isAppOnlyToolName(name) {
  return APP_ONLY_TOOLS.some((t) => t.name === name);
}
