import type { ExecPolicyMethods } from "./exec-policy.js";
import type { ConnectionLifecycleMethods } from "./connection-lifecycle.js";
import type { DirectoryTransferMethods } from "./directory-transfers.js";
import type { AgentUploadMethods } from "./agent-uploads.js";
// Types for the runtime composition in src/index.js. No runtime import cycle.
import type { SshOpsService } from "../index.js";
import type { RemoteWorkspaceMethods } from "./workspace.js";
import type { ConnectionMethods } from "./connection.js";
import type { ResourceMethods } from "./resources.js";
import type { SettingsMethods } from "./settings.js";
import type { TerminalMethods } from "./terminal.js";
import type { BatchMethods } from "./batch.js";
import type { ExecMethods } from "./exec.js";
import type { SftpMethods } from "./sftp.js";
import type { SessionLogMethods } from "./session-logs.js";

declare module "../index.js" {
  interface SshOpsService {
    operatorApprovalTtlMs?: number;
    assertRemoteWorkspaceTarget: RemoteWorkspaceMethods["assertRemoteWorkspaceTarget"];
    remoteWorkspacePromptFor: RemoteWorkspaceMethods["remoteWorkspacePromptFor"];
    resolveCredentialAuth: ConnectionMethods["resolveCredentialAuth"];
    connectInternal: ConnectionMethods["connectInternal"];
    openUploadConnection: ConnectionMethods["openUploadConnection"];
    log: ConnectionMethods["log"];
    closeConnectionTunnels: ConnectionLifecycleMethods["closeConnectionTunnels"];
    ensureAlive: ConnectionLifecycleMethods["ensureAlive"];
    requireProfileTable: ResourceMethods["requireProfileTable"];
    requireCredentialTable: ResourceMethods["requireCredentialTable"];
    profileConnect: ResourceMethods["profileConnect"];
    runCommandOnProfile: ResourceMethods["runCommandOnProfile"];
    patchSettingsRecord: SettingsMethods["patchSettingsRecord"];
    resolveExecPolicy: SettingsMethods["resolveExecPolicy"];
    openSession: TerminalMethods["openSession"];
    closeSession: TerminalMethods["closeSession"];
    disconnect: ConnectionLifecycleMethods["disconnect"];
    appendSessionOutput: TerminalMethods["appendSessionOutput"];
    fallbackPrompt: TerminalMethods["fallbackPrompt"];
    recordExit: TerminalMethods["recordExit"];
    rememberExit: TerminalMethods["rememberExit"];
    authorizeExec: ExecPolicyMethods["authorizeExec"];
    prepareTerminalInput: ExecPolicyMethods["prepareTerminalInput"];
    attachTransportHandlers: ConnectionLifecycleMethods["attachTransportHandlers"];
    connectClient: ConnectionMethods["connectClient"];
    ensureRemoteDir: DirectoryTransferMethods["ensureRemoteDir"];
    sftpUploadLocalFile: AgentUploadMethods["sftpUploadLocalFile"];
    consumeOperatorApproval: BatchMethods["consumeOperatorApproval"];
    collectExecOutput: ExecMethods["collectExecOutput"];
    execRawOnClient: ExecMethods["execRawOnClient"];
    resolveLoginShell: ExecMethods["resolveLoginShell"];
    updateInputMirror: ExecPolicyMethods["updateInputMirror"];
    resolveConnection: ExecMethods["resolveConnection"];
    requireSftp: SftpMethods["requireSftp"];
    sftpDeadline: SftpMethods["sftpDeadline"];
    sftpWriteFile: SftpMethods["sftpWriteFile"];
    sftpCall: SftpMethods["sftpCall"];
    removeSftpPartial: SftpMethods["removeSftpPartial"];
    sessionLogStore: SessionLogMethods["sessionLogStore"];
  }
}

declare module "./workspace.js" { interface RemoteWorkspaceMethods extends SshOpsService {} }
declare module "./connection.js" { interface ConnectionMethods extends SshOpsService {} }
declare module "./resources.js" { interface ResourceMethods extends SshOpsService {} }
declare module "./settings.js" { interface SettingsMethods extends SshOpsService {} }
declare module "./terminal.js" { interface TerminalMethods extends SshOpsService {} }
declare module "./batch.js" { interface BatchMethods extends SshOpsService {} }
declare module "./database.js" { interface DatabaseMethods extends SshOpsService {} }
declare module "./exec.js" { interface ExecMethods extends SshOpsService {} }
declare module "./sftp.js" { interface SftpMethods extends SshOpsService {} }
declare module "./tunnels.js" { interface TunnelMethods extends SshOpsService {} }
declare module "./session-logs.js" { interface SessionLogMethods extends SshOpsService {} }
declare module "./agent-uploads.js" { interface AgentUploadMethods extends SshOpsService {} }
declare module "./directory-transfers.js" { interface DirectoryTransferMethods extends SshOpsService {} }
declare module "./connection-lifecycle.js" { interface ConnectionLifecycleMethods extends SshOpsService {} }
declare module "./exec-policy.js" { interface ExecPolicyMethods extends SshOpsService {} }
