/**
 * Install the built agy-ssh-ops plugin into ~/.gemini/config/plugins/ssh-ops
 * via symlink so rebuilds take effect immediately.
 */
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDist = resolve(rootDir, "dist", "plugin");

if (!existsSync(join(pluginDist, "plugin.json"))) {
  console.error("dist/plugin is not built yet. Run `npm run build` first.");
  process.exit(1);
}

const pluginsRoot = join(homedir(), ".gemini", "config", "plugins");
const targetDir = join(pluginsRoot, "ssh-ops");
mkdirSync(pluginsRoot, { recursive: true });

let existed = false;
try {
  lstatSync(targetDir);
  existed = true;
} catch {}

if (existed) {
  rmSync(targetDir, { recursive: true, force: true });
}

symlinkSync(pluginDist, targetDir, "dir");
console.log(`Installed ssh-ops plugin symlink:\n  ${targetDir} -> ${pluginDist}`);
console.log("\nIf the MCP server was already running, restart it from Antigravity MCP Servers settings or run:");
console.log(`  curl -sf -H "Content-Type: application/json" -H "x-codeium-csrf-token: \${ANTIGRAVITY_CSRF_TOKEN}" -d '{"serverName": "ssh-ops_ssh-ops"}' "http://\${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers"`);
