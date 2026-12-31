/**
 * agy-ssh-ops host service: manages ssh2 connections, PTY shell sessions,
 * SFTP transfers, port-forwarding tunnels, session logs, and multi-engine
 * database connections without any DSH/Cordis runtime dependency.
 */
import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import { STREAM_CHUNK_BYTES } from "./terminal-output.js";
import { noConnectionGuidance } from "./agent-connect.js";
import { fail } from "./envelope.js";
import { DbOpsManager } from "./db-ops.js";
import { TransferTasks } from "./transfer-tasks.js";
import { KnownHosts } from "./hostkey.js";
import { RemoteWorkspaceStore, remoteWorkspaceDomainSpec } from "./remote-workspace.js";
import { currentToolConversationId } from "./tools/conversation.js";
import { registerSshSessionTools } from "./tools/ssh-session.js";
import { registerSftpTools } from "./tools/sftp.js";
import { registerTunnelTools } from "./tools/tunnel.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerDbTools } from "./tools/db.js";
import { registerSessionLogTools } from "./tools/session-log.js";
import { t, setLanguage } from "./i18n/core.js";
import { HostRuntimeContext } from "./host/runtime-context.js";
import { uiPrefsDomainSpec } from "./host/storage-domain.js";
import {
  MAX_BUFFER_BYTES,
  STREAM_ATTACH_TAIL_BYTES,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_CAPTURE_BYTES,
  READ_TIMEOUT_MS,
  STREAM_HEARTBEAT_MS,
  parseDbRows,
  parseDbToolRegistration
} from "./service/shared.js";
import {
  profileDomainSpec,
  credentialDomainSpec,
  dbAuditDomainSpec,
  dbProfileDomainSpec,
  knownHostDomainSpec,
  settingsDomainSpec,
  SETTINGS_ROW_ID,
  loadSettingsRecord
} from "./service/domains.js";
import { applyMixins } from "./service/mixin.js";
import { RemoteWorkspaceMethods } from "./service/workspace.js";
import { ConnectionMethods } from "./service/connection.js";
import { ResourceMethods } from "./service/resources.js";
import { SettingsMethods } from "./service/settings.js";
import { TerminalMethods } from "./service/terminal.js";
import { BatchMethods } from "./service/batch.js";
import { DatabaseMethods } from "./service/database.js";
import { DbAudit } from "./service/db-audit.js";
import { ExecMethods } from "./service/exec.js";
import { BrowserTransfers } from "./service/browser-transfers.js";
import { AgentUploadMethods } from "./service/agent-uploads.js";
import { DirectoryTransferMethods } from "./service/directory-transfers.js";
import { ConnectionLifecycleMethods } from "./service/connection-lifecycle.js";
import { ExecPolicyMethods } from "./service/exec-policy.js";
import { SftpMethods } from "./service/sftp.js";
import { TunnelMethods } from "./service/tunnels.js";
import { SessionLogMethods } from "./service/session-logs.js";

export { proxyDialTarget, LEGACY_VRP_ALGORITHMS, isKexMismatchError, normalizeTerminalEol } from "./service/shared.js";
export {
  profileDomainSpec,
  credentialDomainSpec,
  dbAuditDomainSpec,
  dbProfileDomainSpec,
  knownHostDomainSpec,
  settingsDomainSpec,
  normalizeDefaultUsername,
  loadSettingsRecord
} from "./service/domains.js";
export { HostRuntimeContext } from "./host/runtime-context.js";

export class SshOpsService {
  /** connectionId -> live connection record */
  connections = new Map();
  /** @type {Map<string, AbortController>} */
  dbQueries = new Map();
  /** @type {Map<string, string>} */
  dbBindings = new Map();
  /** @type {Map<string, () => void>} */
  dbWatches = new Map();
  /** sessionId -> live PTY shell session record */
  sessions = new Map();
  /** sessionId -> tombstoned exit records for late reads */
  exitedSessions = new Map();
  /** callId -> operator approval voucher for one agent-originated dangerous command */
  operatorApprovals = new Map();
  /** batchId -> operator-selected batch exec task awaiting selection/execution */
  batchTasks = new Map();
  /** The connection currently represented by the terminal panel */
  activeConnectionId = null;
  agentAutoConnect = false;
  execPolicy = "standard";
  execPolicyAllow = [];
  execPolicyExact = [];
  defaultUsername = null;
  language = null;
  autoApplySystemLanguage = true;
  profileTable = null;
  groupTable = null;
  credentialTable = null;
  dbProfileTable = null;
  knownHostTable = null;
  knownHosts = null;
  settingsTable = null;
  remoteWorkspaceTable = null;
  remoteWorkspaces = null;
  uiPrefsTable = null;
  resumingUploads = new Set();

  constructor(ctx, config = {}) {
    this.ctx = ctx;
    const defaultDataDir = ctx?.dataDir ?? joinPath(homedir(), ".agy-ssh-ops");
    this.config = {
      defaultReadTimeoutMs: READ_TIMEOUT_MS,
      maxBufferBytes: MAX_BUFFER_BYTES,
      maxCommandOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
      maxCaptureBytes: MAX_CAPTURE_BYTES,
      streamHeartbeatMs: STREAM_HEARTBEAT_MS,
      streamAttachTailBytes: STREAM_ATTACH_TAIL_BYTES,
      streamChunkBytes: STREAM_CHUNK_BYTES,
      registerDbAgentTools: parseDbToolRegistration(),
      dbToolsOnDemand: !/^(0|false)$/i.test(process.env.AGY_SSH_OPS_DB_TOOLS_ON_DEMAND ?? ""),
      maxDbRows: parseDbRows(),
      sessionLogEnabled: true,
      sessionLogDir: joinPath(defaultDataDir, "logs"),
      transferJournalPath: joinPath(defaultDataDir, "transfer-journal.json"),
      ...config
    };

    this.browserTransfers = new BrowserTransfers(this);
    this.transferTasks = new TransferTasks({ journalPath: this.config.transferJournalPath });
    this.dbOps = new DbOpsManager(this, this.config.maxDbRows);

    ctx.effect(() => async () => {
      await this.browserTransfers.close();
      for (const task of this.transferTasks.entries.values()) {
        task.controller.abort(new Error("Service disposed"));
      }
      this.transferTasks.close();
      for (const conn of this.connections.values()) {
        conn.closing = true;
        if (conn.reconnectTimer !== null) clearTimeout(conn.reconnectTimer);
        this.closeConnectionTunnels(conn);
        try { conn.client?.end(); } catch {}
        for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
      }
      this.connections.clear();
      this.sessions.clear();
      this.exitedSessions.clear();
      for (const voucher of this.operatorApprovals.values()) {
        if (voucher.timer !== undefined) clearTimeout(voucher.timer);
      }
      this.operatorApprovals.clear();
      this.activeConnectionId = null;
      await this.dbOps.closeAll();
    }, "ssh-ops: cleanup");
  }

  async init() {
    const domain = await this.ctx.storageDomain.open(profileDomainSpec);
    this.profileTable = domain.table("profiles");
    this.groupTable = domain.table("groups");
    this.ctx.effect(() => () => domain.close(), "ssh-ops: profile domain close");

    const credentialDomain = await this.ctx.storageDomain.open(credentialDomainSpec);
    this.credentialTable = credentialDomain.table("credentials");
    this.ctx.effect(() => () => credentialDomain.close(), "ssh-ops: credential domain close");

    const dbDomain = await this.ctx.storageDomain.open(dbProfileDomainSpec);
    this.dbProfileTable = dbDomain.table("profiles");
    this.ctx.effect(() => () => dbDomain.close(), "ssh-ops: db profile domain close");

    const audit = await this.ctx.storageDomain.open(dbAuditDomainSpec);
    this.auditStore = new DbAudit(audit);
    this.ctx.effect(() => async () => {
      for (const controller of this.dbQueries.values()) controller.abort();
      for (const wake of this.dbWatches.values()) wake();
      this.dbBindings.clear();
      await this.auditStore.stop();
      audit.close();
    }, "ssh-ops: database audit close");

    const knownHostDomain = await this.ctx.storageDomain.open(knownHostDomainSpec);
    this.knownHostTable = knownHostDomain.table("known_hosts");
    this.knownHosts = new KnownHosts(this.knownHostTable);
    this.ctx.effect(() => () => knownHostDomain.close(), "ssh-ops: known-host domain close");

    const settingsDomain = await this.ctx.storageDomain.open(settingsDomainSpec);
    this.settingsTable = settingsDomain.table("settings");
    this.ctx.effect(() => () => settingsDomain.close(), "ssh-ops: settings domain close");

    const uiPrefsDomain = await this.ctx.storageDomain.open(uiPrefsDomainSpec);
    this.uiPrefsTable = uiPrefsDomain.table("prefs");
    this.ctx.effect(() => () => uiPrefsDomain.close(), "ssh-ops: ui prefs domain close");

    try {
      const settingsRecord = this.settingsTable.get(SETTINGS_ROW_ID) ?? {};
      const loaded = loadSettingsRecord(settingsRecord);
      this.agentAutoConnect = loaded.agentAutoConnect;
      this.featureSettings = settingsRecord.features;
      this.execPolicy = loaded.execPolicy;
      this.execPolicyAllow = loaded.execPolicyAllow;
      this.execPolicyExact = loaded.execPolicyExact;
      this.defaultUsername = loaded.defaultUsername;
      this.language = loaded.language;
      this.autoApplySystemLanguage = loaded.autoApplySystemLanguage;
      if (settingsRecord.autoApplySystemLanguage === undefined) {
        await this.settingsTable.put(SETTINGS_ROW_ID, {
          ...settingsRecord,
          autoApplySystemLanguage: true,
          updatedAt: new Date().toISOString()
        });
      }
      if (this.language !== null) setLanguage(this.language);
    } catch {}

    const workspaceDomain = await this.ctx.storageDomain.open(remoteWorkspaceDomainSpec);
    this.remoteWorkspaceTable = workspaceDomain.table("workspaces");
    this.remoteWorkspaces = new RemoteWorkspaceStore(this.remoteWorkspaceTable);
    this.ctx.effect(() => () => workspaceDomain.close(), "ssh-ops: remote workspace domain close");

    this.registerTools(this.ctx);
  }

  async dispose() {
    await this.ctx.dispose();
  }

  // ── UI Preferences (Server-backed localStorage replacement) ────────────────

  uiPrefsLoad() {
    const entries = Object.create(null);
    if (this.uiPrefsTable) {
      for (const [key, row] of this.uiPrefsTable.entries()) {
        entries[key] = row.value;
      }
    }
    return { ok: true, value: { entries } };
  }

  async uiPrefsPatch({ set = {}, remove = [] } = {}) {
    if (!this.uiPrefsTable) {
      return { ok: false, error: fail("ui-prefs-not-ready", "UI preference storage is not ready") };
    }
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(set)) {
      if (typeof key === "string" && key.length > 0 && typeof value === "string") {
        await this.uiPrefsTable.put(key, { value, updatedAt: now });
      }
    }
    for (const key of remove) {
      if (typeof key === "string" && key.length > 0) {
        await this.uiPrefsTable.delete(key);
      }
    }
    return { ok: true, value: { saved: true } };
  }

  // ── Core session methods ───────────────────────────────────────────────────

  async list(request = {}) {
    const connections = [];
    for (const [connectionId, c] of this.connections) {
      const sessionIds = [...c.sessions];
      const connection = {
        connectionId,
        host: c.host,
        port: c.port,
        username: c.username,
        connected: !c.dead && !c.closing,
        sessions: sessionIds
      };
      const sessionOwners = {};
      for (const sessionId of sessionIds) {
        const owner = this.sessions?.get(sessionId)?.ownerConversationId;
        if (owner) sessionOwners[sessionId] = owner;
      }
      if (Object.keys(sessionOwners).length > 0) connection.sessionOwners = sessionOwners;
      if (c.name !== undefined) connection.name = c.name;
      if ([...c.sessions].some((sessionId) => this.sessions?.get(sessionId)?.openedBy === "agent")) {
        connection.agentSession = true;
      }
      if (c.agentRevealId !== undefined) connection.agentRevealId = c.agentRevealId;
      connections.push(connection);
    }
    const pinnedConnectionId = this.pinnedTarget(request.conversationId);
    const value = { connections, activeConnectionId: pinnedConnectionId ?? this.activeConnectionId };
    if (pinnedConnectionId !== undefined) value.pinnedConnectionId = pinnedConnectionId;
    if (request.includeSidebarPreference === true) {
      if (pinnedConnectionId !== undefined) value.globalActiveConnectionId = this.activeConnectionId;
      value.autoRevealSidebar = this.featureSettings?.autoRevealSidebar !== false;
    }
    if (this.agentAutoConnect) {
      try {
        value.resources = this.savedResourceSummaries();
      } catch {}
    }
    return { ok: true, value };
  }

  savedResourceSummaries() {
    const connectedProfileIds = new Set(
      [...this.connections.values()].map((connection) => connection.profileId).filter(Boolean)
    );
    return [...this.requireProfileTable().entries()]
      .map(([profileId, record]) => ({
        profileId,
        name: record.name,
        host: record.host,
        port: record.port,
        username: record.username,
        connected: connectedProfileIds.has(profileId)
      }))
      .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
  }

  savedResourceNameList() {
    if (!this.agentAutoConnect) return [];
    try {
      return [...this.requireProfileTable().values()]
        .map((record) => record.name)
        .sort((left, right) => left.localeCompare(right.name, "zh-Hans-CN"));
    } catch {
      return [];
    }
  }

  pinnedTarget(conversationId = currentToolConversationId()) {
    if (conversationId === undefined) return undefined;
    const targets = this.settingsTable?.get(SETTINGS_ROW_ID)?.conversationTargets;
    return targets && Object.hasOwn(targets, conversationId) ? targets[conversationId] : undefined;
  }

  async selectConnection(request) {
    if (request.conversationId !== undefined) {
      if (request.connectionId !== null) {
        const connection = this.connections.get(request.connectionId);
        if (connection === undefined || connection.dead || connection.closing) {
          return { ok: false, error: fail("connection-lost", t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。")) };
        }
      }
      try {
        await this.patchSettingsRecord((previous) => {
          const conversationTargets = { ...previous.conversationTargets, [request.conversationId]: request.connectionId };
          if (request.connectionId === null) delete conversationTargets[request.conversationId];
          return { ...previous, conversationTargets };
        });
      } catch {
        return { ok: false, error: fail("conversation-target-save", t("无法保存此对话的 SSH 目标。")) };
      }
      return { ok: true, value: { activeConnectionId: request.connectionId ?? this.activeConnectionId } };
    }
    const connection = this.connections.get(request.connectionId);
    if (connection === void 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    }
    if (connection.dead || connection.closing) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is not usable`) };
    }
    this.activeConnectionId = request.connectionId;
    return { ok: true, value: { activeConnectionId: this.activeConnectionId } };
  }

  // ── Agent tools ────────────────────────────────────────────────────────────

  configuredToolGroups() {
    return {
      dbTools: this.config?.registerDbAgentTools !== false && this.featureSettings?.dbTools !== false,
      tunnelTools: this.featureSettings?.tunnelTools !== false,
      logTools: this.featureSettings?.logTools !== false
    };
  }

  registerTools(ctx) {
    registerSshSessionTools(ctx, this);
    registerSftpTools(ctx, this);
    const groups = this.configuredToolGroups();
    if (groups.tunnelTools) registerTunnelTools(ctx, this);
    registerBatchTools(ctx, this);
    if (groups.dbTools) registerDbTools(ctx, this, { onDemand: this.config?.dbToolsOnDemand });
    if (groups.logTools) registerSessionLogTools(ctx, this);
    this.registeredToolGroups = groups;
  }
}

applyMixins(SshOpsService, [
  RemoteWorkspaceMethods,
  ConnectionMethods,
  ResourceMethods,
  SettingsMethods,
  TerminalMethods,
  BatchMethods,
  DatabaseMethods,
  ExecMethods,
  AgentUploadMethods,
  DirectoryTransferMethods,
  ConnectionLifecycleMethods,
  ExecPolicyMethods,
  SftpMethods,
  TunnelMethods,
  SessionLogMethods
]);

export async function createSshOpsService({ dataDir, config = {} } = {}) {
  const resolvedDataDir = dataDir ?? joinPath(homedir(), ".agy-ssh-ops");
  const ctx = new HostRuntimeContext({ dataDir: resolvedDataDir });
  const service = new SshOpsService(ctx, config);
  await service.init();
  return service;
}

export default SshOpsService;
