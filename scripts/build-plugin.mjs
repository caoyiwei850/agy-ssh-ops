/**
 * Assemble the complete Antigravity plugin bundle in dist/plugin/.
 * Verifies required files, plugin.json schema compliance, and UI bundle sizes.
 */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = resolve(rootDir, "dist", "plugin");

const ALLOWED_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled"
]);

mkdirSync(pluginDir, { recursive: true });

for (const file of ["plugin.json", "mcp_config.json", "hooks.json", "README.md", "LICENSE"]) {
  const src = resolve(rootDir, file);
  if (existsSync(src)) {
    cpSync(src, resolve(pluginDir, file));
  }
}

for (const dir of ["assets", "skills", "rules", "locale", "hooks"]) {
  const src = resolve(rootDir, dir);
  if (existsSync(src)) {
    cpSync(src, resolve(pluginDir, dir), { recursive: true });
  }
}

try { chmodSync(resolve(pluginDir, "hooks", "ssh-ops-hook.mjs"), 0o755); } catch {}

// Mark dist/plugin as ESM and link repository node_modules so external drivers resolve cleanly.
writeFileSync(resolve(pluginDir, "package.json"), JSON.stringify({
  name: "ssh-ops-plugin-runtime",
  version: JSON.parse(readFileSync(resolve(pluginDir, "plugin.json"), "utf8")).version,
  private: true,
  type: "module"
}, null, 2) + "\n", "utf8");

const targetNodeModules = resolve(rootDir, "node_modules");
const pluginNodeModules = resolve(pluginDir, "node_modules");
if (existsSync(pluginNodeModules) || (() => { try { lstatSync(pluginNodeModules); return true; } catch { return false; } })()) {
  rmSync(pluginNodeModules, { recursive: true, force: true });
}
symlinkSync(targetNodeModules, pluginNodeModules, "dir");

// Validate plugin.json
const manifest = JSON.parse(readFileSync(resolve(pluginDir, "plugin.json"), "utf8"));
for (const key of Object.keys(manifest)) {
  if (!ALLOWED_MANIFEST_KEYS.has(key)) {
    throw new Error(`Disallowed top-level key in plugin.json: "${key}"`);
  }
}
if (!manifest.name || !manifest.description) {
  throw new Error("plugin.json must define non-empty name and description");
}
if (!existsSync(resolve(pluginDir, manifest.logo))) {
  throw new Error(`plugin.json logo missing: ${manifest.logo}`);
}

// Validate built artifacts (both official aux_pane/global UI bundles and optional native bundle).
for (const rel of ["bin/ssh-ops-mcp.mjs", "ui/panel.html", "ui/workbench.html", "native/workbench.iife.js", "native/standalone.iife.js", "native/window-server.mjs", "skills/ssh-ops/SKILL.md", "rules/AGENTS.md", "hooks.json", "hooks/ssh-ops-hook.mjs"]) {
  const abs = resolve(pluginDir, rel);
  if (!existsSync(abs)) {
    throw new Error(`Missing required plugin artifact: ${rel}`);
  }
}
for (const html of ["ui/panel.html", "ui/workbench.html"]) {
  const bytes = statSync(resolve(pluginDir, html)).size;
  if (bytes >= 10 * 1024 * 1024) {
    throw new Error(`${html} exceeds 10 MiB limit (${bytes} bytes)`);
  }
}

console.log(`build-plugin: assembled valid Antigravity plugin at ${pluginDir}`);
