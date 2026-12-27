/**
 * Lightweight standalone local window server for SSH Ops v0.2.0.
 *
 * Security model:
 * - Zero CDP / debugging port dependency; does not modify Antigravity.app.
 * - Binds strictly to 127.0.0.1 on an ephemeral port.
 * - Requires a cryptographically random per-session token on all /api/ops requests.
 * - Proxies every operation directly to the shared private ops.sock owned by the MCP backend.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultIpcDir } from "../mcp/native-runtime.js";
import { operation } from "../mcp/native-control.js";

const here = dirname(fileURLToPath(import.meta.url));

function defaultBundlePath() {
  const candidates = [
    resolve(here, "standalone.iife.js"),
    resolve(here, "..", "native", "standalone.iife.js"),
    resolve(here, "..", "..", "dist", "plugin", "native", "standalone.iife.js")
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

function safeEqualToken(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function htmlPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SSH Ops</title>
<style>
  html,body,#root{margin:0;padding:0;height:100%;width:100%;overflow:hidden;color-scheme:light dark;font:14px/1.5 system-ui,-apple-system,sans-serif;}
</style>
</head>
<body>
<div id="root"></div>
<script src="/standalone.iife.js"></script>
</body>
</html>`;
}

export async function startWindowServer({
  ipcDir = process.env.AGY_SSH_OPS_POOL_DIR || defaultIpcDir(),
  bundlePath = defaultBundlePath(),
  token = randomBytes(24).toString("hex")
} = {}) {
  const bundleJs = existsSync(bundlePath) ? readFileSync(bundlePath, "utf8") : "";

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(htmlPage());
      return;
    }

    if (req.method === "GET" && url.pathname === "/standalone.iife.js") {
      if (!bundleJs) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("standalone bundle not built. Run npm run build.");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(bundleJs);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/ops") {
      const provided = req.headers["x-ssh-ops-token"];
      if (!safeEqualToken(provided, token)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      try {
        const msg = await readJsonBody(req);
        const reply = await operation(ipcDir, msg);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(JSON.stringify(reply));
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err?.message ?? "ipc-unavailable" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const launchUrl = `http://127.0.0.1:${port}/#${encodeURIComponent(token)}`;

  const close = () => new Promise((done) => server.close(() => done()));
  return { server, port, token, url: launchUrl, ipcDir, close };
}

export function openAppWindow(url) {
  if (process.platform === "darwin") {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(chrome)) {
      execFile(chrome, [`--app=${url}`, "--new-window"], () => {});
      return "chrome-app";
    }
    execFile("/usr/bin/open", [url], () => {});
    return "open";
  }
  return "manual";
}

// Direct CLI invocation: node window-server.mjs [--open]
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const shouldOpen = process.argv.includes("--open");
  const win = await startWindowServer();
  console.log(`SSH Ops standalone window ready: ${win.url}`);
  console.log(`Connected to shared IPC directory: ${win.ipcDir}`);
  if (shouldOpen) {
    const mode = openAppWindow(win.url);
    console.log(`Launched window via: ${mode}`);
  }
  const shutdown = async () => {
    await win.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
