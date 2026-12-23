/**
 * Bundle the Antigravity MCP Server CLI into dist/plugin/bin/ssh-ops-mcp.mjs.
 * Native/DB drivers stay external so binary/CJS resolution remains rock-solid.
 */
import { build } from "esbuild";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(rootDir, "dist", "plugin", "bin");
const outFile = resolve(outDir, "ssh-ops-mcp.mjs");

mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [resolve(rootDir, "src", "mcp", "cli.js")],
  outfile: outFile,
  format: "esm",
  platform: "node",
  target: "node20",
  bundle: true,
  sourcemap: false,
  banner: {
    js: [
      "import { createRequire as __agyCreateRequire } from 'node:module';",
      "const require = __agyCreateRequire(import.meta.url);"
    ].join("\n")
  },
  external: [
    "ssh2",
    "mysql2",
    "pg",
    "pg-cursor",
    "redis",
    "mongodb"
  ],
  logLevel: "info"
});

try { chmodSync(outFile, 0o755); } catch {}
console.log(`build-mcp: wrote ${outFile}`);
