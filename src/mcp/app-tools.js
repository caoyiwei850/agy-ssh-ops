import {currentPin} from './current-conversation.js';
/**
 * App-only MCP tools (`_meta.ui.visibility = ["app"]`).
 *
 * These tools are hidden from the model and callable ONLY by the MCP App UI
 * (aux_pane & global views). They carry UI RPCs, secret writes, persistent UI
 * preferences, operator approval decisions, and local-disk SFTP transfers.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { browserTransferSchema } from "../service/browser-transfers.js";
import { DESCRIPTORS } from "../descriptors.js";
import { credentialRef } from "../host/credentials-store.js";
import { fail } from "../envelope.js";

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
        action: { type: "string", enum: ["upload", "download"] },
        connectionId: { type: "string" },
        localPath: { type: "string" },
        remotePath: { type: "string" },
        overwrite: { type: "boolean" }
      },
      required: ["action", "connectionId", "localPath", "remotePath"]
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

async function handleLocalDownload(service, { connectionId, localPath, remotePath, overwrite = false }) {
  if (!isAbsolute(localPath)) {
    return { ok: false, error: fail("invalid-path", "localPath must be an absolute path on the host machine") };
  }
  let targetPath = resolve(localPath);
  try {
    const info = await stat(targetPath);
    if (info.isDirectory()) {
      targetPath = resolve(targetPath, basename(remotePath) || "download");
    } else if (!overwrite) {
      return { ok: false, error: fail("file-exists", `Local file already exists: ${targetPath}`) };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return { ok: false, error: fail("local-stat-failed", err.message) };
    }
    await mkdir(dirname(targetPath), { recursive: true });
  }

  const selected = service.resolveConnection(connectionId);
  if (!selected.ok) return selected;
  const sftpRes = await service.requireSftp(selected.connection);
  if (!sftpRes.ok) return sftpRes;
  const sftp = sftpRes.sftp;

  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.part`;
  const hash = createHash("sha256");
  let bytes = 0;

  try {
    await new Promise((resolveDone, rejectDone) => {
      const readStream = sftp.createReadStream(remotePath);
      const writeStream = createWriteStream(tmpPath);
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) rejectDone(err);
        else resolveDone();
      };
      readStream.on("data", (chunk) => {
        bytes += chunk.length;
        hash.update(chunk);
      });
      readStream.on("error", done);
      writeStream.on("error", done);
      writeStream.on("finish", () => done());
      readStream.pipe(writeStream);
    });
    await rename(tmpPath, targetPath);
    return {
      ok: true,
      value: {
        localPath: targetPath,
        remotePath,
        bytes,
        sha256: hash.digest("hex")
      }
    };
  } catch (error) {
    try { await unlink(tmpPath); } catch {}
    return { ok: false, error: fail("download-failed", error?.message ?? String(error)) };
  }
}

export async function handleAppOnlyTool({ name, args = {}, service, approvalGate, onToolsChanged }) {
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
    if (args.action === "upload") {
      const res = await service.sftpUploadLocalFile({
        connectionId: args.connectionId,
        localPath: args.localPath,
        remotePath: args.remotePath,
        overwrite: args.overwrite === true
      });
      return wrapAppEnvelope(res);
    }
    if (args.action === "download") {
      const res = await handleLocalDownload(service, args);
      return wrapAppEnvelope(res);
    }
    return wrapAppEnvelope({ ok: false, error: fail("invalid-action", `Unsupported transfer action "${args.action}"`) });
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
