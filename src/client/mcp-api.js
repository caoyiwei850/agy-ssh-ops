/**
 * Antigravity MCP App client bridge.
 *
 * Subclasses SshApi so every existing React component (SshPanel, SshFiles,
 * SshDatabase, SshResources, SshTunnels, SshLogs, XtermView) communicates over
 * `app.callServerTool()` to the app-only MCP tools without touching DSH Typert.
 */
import { transferFile } from "./files/transfer.js";
import { SshApi, SshApiError } from "./api.js";

function unwrapToolEnvelope(result, fallbackMethod) {
  if (!result) {
    throw new SshApiError("rpc-failed", `Empty MCP response for "${fallbackMethod}"`);
  }
  if (result.isError) {
    const msg = result.content?.[0]?.text ?? `MCP tool error for "${fallbackMethod}"`;
    throw new SshApiError("mcp-error", msg);
  }
  let envelope = result.structuredContent;
  if (!envelope && typeof result.content?.[0]?.text === "string") {
    try { envelope = JSON.parse(result.content[0].text); } catch {}
  }
  if (!envelope || typeof envelope.ok !== "boolean") {
    throw new SshApiError("bad-envelope", `Unexpected response shape for "${fallbackMethod}"`);
  }
  if (envelope.ok) return envelope.value;
  throw new SshApiError(envelope.error?.code ?? "rpc-failed", envelope.error?.message ?? "remote call failed");
}

export class AntigravitySshApi extends SshApi {
  /** @param {import("@modelcontextprotocol/ext-apps").App} app */
  constructor(app) {
    super(() => undefined);
    this.app = app;
    this.supportsLocalTransfer = true;
  }

  async call(method, args = {}) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_rpc",
      arguments: { method, args }
    });
    return unwrapToolEnvelope(result, method);
  }

  /**
   * Isolated MCP App iframes have no direct Gateway WebSocket mux; returning
   * null makes XtermView seamlessly use server-buffered `api.read()` polling.
   */
  async streamTerminal() {
    return null;
  }

  sftpUploadFile(connectionId, path, file, onProgress, signal, { overwrite = false } = {}) {
    return transferFile(this, { connectionId, path, file, overwrite, onProgress, signal });
  }

  sftpDownloadFile(connectionId, path, destination, onProgress, signal) {
    return transferFile(this, { connectionId, path, destination, onProgress, signal });
  }

  // ── App-only extensions ────────────────────────────────────────────────────

  async uiPrefsLoad() {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_prefs",
      arguments: { action: "load" }
    });
    return unwrapToolEnvelope(result, "uiPrefsLoad");
  }

  async uiPrefsPatch({ set = {}, remove = [] }) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_prefs",
      arguments: { action: "patch", set, remove }
    });
    return unwrapToolEnvelope(result, "uiPrefsPatch");
  }

  async approvalList() {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_approval",
      arguments: { action: "list" }
    });
    return unwrapToolEnvelope(result, "approvalList");
  }

  async approvalDecide(id, decision) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_approval",
      arguments: { action: decision === "allow" ? "allow" : "reject", id }
    });
    return unwrapToolEnvelope(result, "approvalDecide");
  }

  async localUpload({ connectionId, localPath, remotePath, overwrite = false }) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_local_transfer",
      arguments: { action: "upload", connectionId, localPath, remotePath, overwrite }
    });
    return unwrapToolEnvelope(result, "localUpload");
  }

  async pickSavePath({ suggestedName }) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_local_transfer",
      arguments: { action: "pick_save", suggestedName }
    }, { timeout: 130000 });
    return unwrapToolEnvelope(result, "pickSavePath");
  }

  async localDownload({ connectionId, localPath, remotePath, overwrite = false }) {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_local_transfer",
      arguments: { action: "download", connectionId, localPath, remotePath, overwrite }
    }, { timeout: 30 * 60 * 1000 }); // One RPC covers both remote packing and streaming to disk.
    return unwrapToolEnvelope(result, "localDownload");
  }

  async conversationList() {
    const result = await this.app.callServerTool({
      name: "ssh_ops_ui_conversations",
      arguments: {}
    });
    return unwrapToolEnvelope(result, "conversationList");
  }
}

export function createAntigravitySshApi(app) {
  return new AntigravitySshApi(app);
}

/**
 * App-only credentials bridge matching the `{ set, unset }` prop contract
 * expected by ConnectDialog and SshResources.
 */
export function createAntigravityCredentials(app) {
  return {
    async set(ref, value) {
      const key = typeof ref === "string" ? ref : ref?.key;
      const result = await app.callServerTool({
        name: "ssh_ops_ui_credential",
        arguments: { action: "set", ref: key, value }
      });
      const envelope = result?.structuredContent ?? (result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : { ok: false });
      return envelope;
    },
    async unset(ref) {
      const key = typeof ref === "string" ? ref : ref?.key;
      const result = await app.callServerTool({
        name: "ssh_ops_ui_credential",
        arguments: { action: "unset", ref: key }
      });
      const envelope = result?.structuredContent ?? (result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : { ok: false });
      return envelope;
    }
  };
}
