/**
 * Build self-contained single-file HTML MCP Apps for Antigravity:
 *   - dist/plugin/ui/panel.html      (aux_pane)
 *   - dist/plugin/ui/workbench.html  (global)
 *
 * Bundles React 18, xterm.js, addons, zod, @modelcontextprotocol/ext-apps,
 * theme-bridge CSS, and the inlined highlight worker into single HTML files
 * with zero external network URLs and strictly under the 10 MiB MCP App limit.
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(rootDir, "dist", "plugin", "ui");
const MAX_HTML_BYTES = 10 * 1024 * 1024;

mkdirSync(outDir, { recursive: true });

const manifest = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const bridgeCss = readFileSync(resolve(rootDir, "src", "client", "theme-bridge.css"), "utf8");

// Bundle highlight web worker source as a string constant.
const workerBuild = await build({
  entryPoints: [resolve(rootDir, "src", "client", "terminal-display", "highlight-worker.js")],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: true
});
const workerSource = workerBuild.outputFiles[0].text;

async function buildSingleFileHtml(entryFile, outFilename, title) {
  const result = await build({
    entryPoints: [resolve(rootDir, "src", "client", entryFile)],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    define: {
      "process.env.NODE_ENV": "\"production\"",
      __DSH_SSH_OPS_VERSION__: JSON.stringify(manifest.version),
      __DSH_HIGHLIGHT_WORKER_SOURCE__: JSON.stringify(workerSource)
    },
    logLevel: "info"
  });

  const jsCode = result.outputFiles[0].text.replaceAll("</script>", "<\\/script>");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${bridgeCss}</style>
</head>
<body>
<div id="root"></div>
<script>${jsCode}</script>
</body>
</html>
`;

  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes >= MAX_HTML_BYTES) {
    throw new Error(`${outFilename} exceeded 10 MiB MCP App limit (${bytes} bytes)`);
  }
  const outPath = resolve(outDir, outFilename);
  writeFileSync(outPath, html, "utf8");
  console.log(`build-ui: wrote ${outFilename} (${(bytes / 1024 / 1024).toFixed(2)} MiB)`);
}

await buildSingleFileHtml("panel-entry.jsx", "panel.html", "SSH Terminal");
await buildSingleFileHtml("workbench-entry.jsx", "workbench.html", "SSH Ops");
