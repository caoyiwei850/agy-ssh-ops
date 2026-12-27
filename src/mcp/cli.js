#!/usr/bin/env node
/**
 * Stdio CLI entrypoint for the agy-ssh-ops Antigravity MCP Server.
 *
 * Arguments:
 *   --data-dir=<path>   Persistent data directory (usually ${PLUGIN_DATA})
 *   --ui-dir=<path>     Directory containing built panel.html & workbench.html
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAgySshOpsMcpServer } from "./server.js";

// Protect MCP stdio framing: never allow stray console.log calls to corrupt stdout.
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) out.dataDir = arg.slice("--data-dir=".length);
    else if (arg === "--data-dir" && argv[i + 1]) out.dataDir = argv[++i];
    else if (arg.startsWith("--ui-dir=")) out.uiDir = arg.slice("--ui-dir=".length);
    else if (arg === "--ui-dir" && argv[i + 1]) out.uiDir = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const here = dirname(fileURLToPath(import.meta.url));
const defaultUiDir = resolve(here, "..", "ui");

const { server, service, dispose } = await createAgySshOpsMcpServer({
  dataDir: args.dataDir,
  uiDir: args.uiDir ?? defaultUiDir
});

let closePool, closeControl, releaseIpc, sidebarBridge;
const nativeIpcEnabled = process.env.AGY_SSH_OPS_NATIVE_IPC !== "0";
if (nativeIpcEnabled) {
  try {
    const { acquireIpcOwnership } = await import("./native-runtime.js");
    const ownership = acquireIpcOwnership(process.env.AGY_SSH_OPS_POOL_DIR);
    if (ownership) {
      releaseIpc = ownership.release;
      const { servePool } = await import("./native-pool.js");
      const { serveControl } = await import("./native-control.js");
      closePool = await servePool(service, ownership.dir);
      closeControl = await serveControl(service, ownership.dir);
      console.error(`[ssh-ops] native IPC ready at ${ownership.dir}`);

      // Optional experimental sidebar DOM bridge: opt-in only so official aux_pane/global layout stays intact.
      if (process.env.AGY_SSH_OPS_SIDEBAR === "1") {
        const { startSidebarBridge } = await import("./native-sidebar.js");
        sidebarBridge = startSidebarBridge({
          ipcDir: ownership.dir,
          bundlePath: resolve(here, "..", "native", "workbench.iife.js")
        });
        console.error("[ssh-ops] optional sidebar mount bridge started");
      }
    } else {
      console.error("[ssh-ops] another live instance owns the IPC directory; skipping duplicate bind");
    }
  } catch (error) {
    await sidebarBridge?.stop();
    await closeControl?.();
    await closePool?.();
    releaseIpc?.();
    console.error(`[ssh-ops] native IPC disabled due to error: ${error?.message ?? error}`);
  }
}

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await sidebarBridge?.stop(); } catch {}
  try { await closeControl?.(); } catch {}
  try { await closePool?.(); } catch {}
  try { releaseIpc?.(); } catch {}
  try { await dispose(); } catch {}
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
