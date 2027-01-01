import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("Phase 4: Packaged dist/plugin passes Antigravity manifest, MCP config, bundled CLI, and UI resource checks", async () => {
  const pluginDir = resolve(import.meta.dirname, "..", "dist", "plugin");
  const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "ssh-ops");
  assert.equal(manifest.displayName, "SSH Ops");
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.ok(existsSync(join(pluginDir, manifest.logo)));

  const mcpConfig = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8"));
  const serverCfg = mcpConfig.mcpServers["ssh-ops"];
  assert.equal(serverCfg.command, "node");
  assert.ok(serverCfg.args.some((a) => a.includes("${PLUGIN_ROOT}/bin/ssh-ops-mcp.mjs")));
  assert.ok(serverCfg.args.some((a) => a.includes("${PLUGIN_DATA}")));

  const skillText = readFileSync(join(pluginDir, "skills", "ssh-ops", "SKILL.md"), "utf8");
  assert.match(skillText, /^---\nname: ssh-ops\n/);
  const rulesText = readFileSync(join(pluginDir, "rules", "AGENTS.md"), "utf8");
  assert.equal(rulesText.startsWith("---"), false, "rules/AGENTS.md must be plain markdown with no frontmatter");
  const hooksCfg = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"));
  assert.ok(hooksCfg["ssh-ops-conversation-pinning"]?.PreToolUse?.length > 0);
  assert.ok(existsSync(join(pluginDir, "hooks", "ssh-ops-hook.mjs")));

  // Launch the ACTUAL bundled binary dist/plugin/bin/ssh-ops-mcp.mjs over stdio
  const dataDir = mkdtempSync(join(tmpdir(), "agy-phase4-plugin-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      join(pluginDir, "bin", "ssh-ops-mcp.mjs"),
      `--data-dir=${dataDir}`,
      `--ui-dir=${join(pluginDir, "ui")}`
    ],
    env: {
      ...process.env,
      AGY_SSH_OPS_NATIVE_IPC: "0"
    },
    stderr: "pipe"
  });
  const client = new Client({ name: "phase4-plugin-verifier", version: "1.0.0" }, { capabilities: {} });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 49);

    // Verify bundled real UI HTML (right aux_pane terminal + left global workbench) is served over MCP resources
    const panel = await client.readResource({ uri: "ui://ssh-ops/panel.html" });
    assert.equal(panel.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(panel.contents[0].text.length > 500_000, "panel.html should serve the full bundled React+xterm app");
    assert.equal(panel.contents[0].text.includes("UI bundle has not been built yet"), false);

    const workbench = await client.readResource({ uri: "ui://ssh-ops/workbench.html" });
    assert.equal(workbench.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(workbench.contents[0].text.length > 200_000, "workbench.html should serve the full bundled app");
    assert.equal(workbench.contents[0].text.includes("UI bundle has not been built yet"), false);

    // Verify entrypoint tool works with `{}`
    const openWb = await client.callTool({ name: "ssh_ops_open_workbench", arguments: {} });
    assert.equal(openWb.isError ?? false, false);
    assert.equal(openWb.structuredContent.surface, "global");
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
