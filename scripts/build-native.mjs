/**
 * Build the formal native SSH Ops workbench bundle for Antigravity.
 * Output: dist/plugin/native/workbench.iife.js
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(rootDir, "dist", "plugin", "native");
const manifest = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const xtermCss = readFileSync(require.resolve("@xterm/xterm/css/xterm.css"), "utf8");

mkdirSync(outDir, { recursive: true });

const result = await build({
  absWorkingDir: resolve(rootDir, "src", "native"),
  entryPoints: ["entry.jsx"],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  globalName: "SshOpsWorkbench",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  inject: ["deck-export.jsx"],
  define: {
    "process.env.NODE_ENV": "\"production\"",
    __SSH_OPS_VERSION__: JSON.stringify(manifest.version),
    XTERM_CSS: JSON.stringify(xtermCss)
  }
});

const outFile = resolve(outDir, "workbench.iife.js");
writeFileSync(outFile, result.outputFiles[0].text, "utf8");
console.log(`build-native: wrote native/workbench.iife.js (${(Buffer.byteLength(result.outputFiles[0].text, "utf8") / 1024).toFixed(1)} KiB)`);

const standaloneResult = await build({
  absWorkingDir: resolve(rootDir, "src", "native"),
  entryPoints: ["standalone-entry.jsx"],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  define: {
    "process.env.NODE_ENV": "\"production\"",
    __SSH_OPS_VERSION__: JSON.stringify(manifest.version),
    XTERM_CSS: JSON.stringify(xtermCss)
  }
});

const standaloneFile = resolve(outDir, "standalone.iife.js");
writeFileSync(standaloneFile, standaloneResult.outputFiles[0].text, "utf8");
console.log(`build-native: wrote native/standalone.iife.js (${(Buffer.byteLength(standaloneResult.outputFiles[0].text, "utf8") / 1024).toFixed(1)} KiB)`);

await build({
  entryPoints: [resolve(rootDir, "src", "native", "window-server.mjs")],
  outfile: resolve(outDir, "window-server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["zod", "ssh2", "mysql2", "pg", "pg-cursor", "redis", "mongodb"]
});
console.log("build-native: wrote native/window-server.mjs");
