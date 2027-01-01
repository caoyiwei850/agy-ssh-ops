/**
 * Antigravity MCP Server for agy-ssh-ops.
 *
 * Exposes:
 * - Two MCP App entrypoint tools:
 *   1. `ssh_ops_open_terminal`  -> aux_pane  (ui://ssh-ops/panel.html)
 *   2. `ssh_ops_open_workbench` -> global    (ui://ssh-ops/workbench.html)
 * - Up to 41 model-facing SSH/SFTP/DB/Tunnel/Log/Batch tools (respecting featureSettings)
 * - 5 app-only tools (`visibility: ["app"]`) for UI RPCs, encrypted credentials,
 *   server-backed UI prefs, fail-closed operator approval, and local file transfers.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { createSshOpsService } from "../index.js";
import { OperatorApprovalGate } from "./approval-gate.js";
import { executeModelTool, toMcpToolDescriptor } from "./tool-bridge.js";
import { APP_ONLY_TOOLS, handleAppOnlyTool, isAppOnlyToolName } from "./app-tools.js";

export const PANEL_RESOURCE_URI = "ui://ssh-ops/panel.html";
export const WORKBENCH_RESOURCE_URI = "ui://ssh-ops/workbench.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

const ENTRYPOINT_TOOLS = [
  {
    name: "ssh_ops_open_terminal",
    title: "SSH Terminal",
    description: "Open or focus the interactive SSH Terminal, SFTP, Tunnels, Logs, and Database panel in the right side pane.",
    inputSchema: {
      type: "object",
      properties: {
        connection_id: { type: "string", description: "Optional active SSH connection ID to focus." },
        tab: { type: "string", enum: ["terminal", "files", "tunnels", "logs", "database"], description: "Optional sub-tab to display." }
      }
    },
    _meta: {
      ui: {
        resourceUri: PANEL_RESOURCE_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "SSH Terminal", hideFloatingComposer: true }
        ]
      }
    }
  },
  {
    name: "ssh_ops_open_workbench",
    title: "SSH Ops",
    description: "Open the full-page SSH Ops Workbench for managing servers, groups, shared credentials, backups, AI safety policies, and full-screen terminals.",
    inputSchema: {
      type: "object",
      properties: {
        section: { type: "string", enum: ["resources", "workbench"], description: "Initial full-page view section." }
      }
    },
    _meta: {
      ui: {
        resourceUri: WORKBENCH_RESOURCE_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "SSH Ops" }
        ]
      }
    }
  }
];

function fallbackPlaceholderHtml(title) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;padding:20px;color:#d7dbe2;background:#14181d;">
  <h3>${title}</h3>
  <p>UI bundle has not been built yet. Run <code>npm run build</code> in agy-ssh-ops.</p>
</body>
</html>`;
}

function readUiHtml(uiDir, filename, fallbackTitle) {
  const envDir = process.env.SSH_OPS_DEV_HTML_DIR;
  const candidates = [
    ...(envDir ? [join(envDir, filename)] : []),
    ...(uiDir ? [join(uiDir, filename)] : [])
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      return readFileSync(filePath, "utf8");
    }
  }
  return fallbackPlaceholderHtml(fallbackTitle);
}

/**
 * Create a wired MCP Server + SshOpsService + OperatorApprovalGate bundle.
 */
export async function createAgySshOpsMcpServer({
  dataDir,
  uiDir,
  approvalTtlMs,
  serviceConfig = {}
} = {}) {
  const service = await createSshOpsService({ dataDir, config: serviceConfig });
  const approvalGate = new OperatorApprovalGate({ ttlMs: approvalTtlMs });
  service.ctx.provide("approval", approvalGate);

  const server = new Server(
    { name: "agy-ssh-ops", version: "0.2.4" },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {}
      }
    }
  );

  const activeModelTools = () => {
    const groups = service.configuredToolGroups();
    return service.ctx.tools.list().filter((tool) => {
      if (!groups.dbTools && tool.name.startsWith("db_")) return false;
      if (!groups.tunnelTools && tool.name.startsWith("tunnel_")) return false;
      if (!groups.logTools && tool.name.startsWith("ssh_session_log_")) return false;
      return true;
    });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const modelTools = activeModelTools().map(toMcpToolDescriptor);
    return {
      tools: [
        ...ENTRYPOINT_TOOLS,
        ...modelTools,
        ...APP_ONLY_TOOLS
      ]
    };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: PANEL_RESOURCE_URI,
          name: "SSH Terminal Panel",
          description: "Interactive SSH terminal, SFTP, tunnels, session logs, and database side pane.",
          mimeType: MCP_APP_MIME,
          _meta: { ui: { prefersBorder: false } }
        },
        {
          uri: WORKBENCH_RESOURCE_URI,
          name: "SSH Ops Workbench",
          description: "Full-page SSH resources, settings, and operations workbench.",
          mimeType: MCP_APP_MIME,
          _meta: { ui: { prefersBorder: false } }
        }
      ]
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params?.uri;
    if (uri === PANEL_RESOURCE_URI) {
      return {
        contents: [{
          uri: PANEL_RESOURCE_URI,
          mimeType: MCP_APP_MIME,
          text: readUiHtml(uiDir, "panel.html", "SSH Terminal"),
          _meta: { ui: { prefersBorder: false } }
        }]
      };
    }
    if (uri === WORKBENCH_RESOURCE_URI) {
      return {
        contents: [{
          uri: WORKBENCH_RESOURCE_URI,
          mimeType: MCP_APP_MIME,
          text: readUiHtml(uiDir, "workbench.html", "SSH Ops Workbench"),
          _meta: { ui: { prefersBorder: false } }
        }]
      };
    }
    throw new Error(`Unknown resource URI: ${uri}`);
  });

  service.nativeEpoch = 0;
  service.nativePending = 0;
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // Any MCP tool may adopt a native connection. Relinquish exclusive ownership.
    service.nativeEpoch++;
    service.nativePending++;
    try { return await dispatch(request, extra); }
    finally { service.nativePending--; }
  });

  async function dispatch(request, extra) {
    const name = request.params?.name;
    const rawArgs = request.params?.arguments ?? {};
    const conversationId = typeof rawArgs._conversation_id === "string" && rawArgs._conversation_id.trim().length > 0
      ? rawArgs._conversation_id.trim()
      : undefined;
    const args = conversationId !== undefined
      ? Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k !== "_conversation_id"))
      : rawArgs;

    if (name === "ssh_ops_open_terminal" || name === "ssh_ops_open_workbench") {
      const listRes = await service.list({
        includeSidebarPreference: true,
        ...(conversationId ? { conversationId } : {})
      });
      const summary = listRes.ok ? listRes.value : { connections: [], activeConnectionId: null };
      const payload = {
        surface: name === "ssh_ops_open_terminal" ? "aux_pane" : "global",
        conversationId: conversationId ?? null,
        pinnedConnectionId: summary.pinnedConnectionId ?? null,
        requestedConnectionId: typeof args.connection_id === "string" ? args.connection_id : null,
        requestedTab: typeof args.tab === "string" ? args.tab : null,
        requestedSection: typeof args.section === "string" ? args.section : null,
        activeConnectionId: summary.activeConnectionId,
        connections: summary.connections
      };
      return {
        content: [{
          type: "text",
          text: `Opened ${name === "ssh_ops_open_terminal" ? "SSH Terminal side pane" : "SSH Ops Workbench"} (${summary.connections.length} active SSH connection(s)).`
        }],
        structuredContent: payload
      };
    }

    if (isAppOnlyToolName(name)) {
      return await handleAppOnlyTool({
        name,
        args,
        service,
        approvalGate,
        onToolsChanged: () => {
          try { server.sendToolListChanged?.(); } catch {}
        }
      });
    }

    const tool = activeModelTools().find((t) => t.name === name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown or disabled tool: ${name}` }]
      };
    }

    return await executeModelTool({
      ctx: service.ctx,
      approvalGate,
      tool,
      args,
      signal: extra?.signal,
      conversationId
    });
  }

  const dispose = async () => {
    try { await service.__standaloneWindow?.close(); } catch {}
    service.__standaloneWindow = null;
    approvalGate.dispose();
    await service.dispose();
  };

  return { server, service, approvalGate, dispose };
}
