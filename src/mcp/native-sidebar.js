/**
 * Formal sidebar mount bridge for SSH Ops v0.2.0.
 *
 * Mounts the built dist/plugin/native/workbench.iife.js bundle into the single
 * Antigravity main window using an isolated renderer world and closed Shadow DOM,
 * then proxies inventory, PTY, SFTP, and ops calls over the shared private ops.sock.
 *
 * Safety & lifecycle:
 * - Connects strictly to 127.0.0.1 using the port advertised by Antigravity's DevToolsActivePort.
 * - Never modifies Antigravity.app or its signature.
 * - Never injects duplicate buttons (checks window[Symbol.for("agy.ssh.ops.workbench")]).
 * - Gracefully idles if DevToolsActivePort is absent or multiple windows exist.
 * - Auto-reconnects on window reload/rebuild and cleanly disposes on MCP shutdown.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { operation } from "./native-control.js";

const here = dirname(fileURLToPath(import.meta.url));
const WORKBENCH_API = 'window[Symbol.for("agy.ssh.ops.workbench")]';
const WORLD_NAME = "ssh-ops-native-workbench";

function devToolsPortFile() {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Antigravity", "DevToolsActivePort");
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA || homedir(), "Antigravity", "DevToolsActivePort");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Antigravity", "DevToolsActivePort");
}

function defaultBundlePath() {
  const candidates = [
    resolve(here, "..", "native", "workbench.iife.js"),
    resolve(here, "..", "..", "dist", "plugin", "native", "workbench.iife.js")
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

async function discoverWindowTarget() {
  const portFile = devToolsPortFile();
  if (!existsSync(portFile)) return null;
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  if (!Number.isInteger(port) || port <= 0) return null;

  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) return null;
  const pages = await res.json();
  const candidates = pages.filter(
    (t) =>
      t.type === "page" &&
      typeof t.url === "string" &&
      /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url) &&
      typeof t.title === "string" &&
      /(^| - )Antigravity$/.test(t.title)
  );
  if (candidates.length !== 1) return null;
  const wsUrl = new URL(candidates[0].webSocketDebuggerUrl);
  if (wsUrl.origin !== `ws://127.0.0.1:${port}`) return null;
  return { wsUrl: wsUrl.href, title: candidates[0].title, port };
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
      else entry.resolve(msg.result);
    };
    ws.onclose = () => {
      for (const entry of this.pending.values()) entry.reject(new Error("CDP closed"));
      this.pending.clear();
    };
  }

  send(method, params = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP not open"));
    }
    const id = ++this.seq;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, contextId) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      contextId,
      awaitPromise: true,
      returnByValue: true
    });
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Evaluation failed");
    }
    return result?.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function sleep(ms, signal) {
  if (signal.aborted) return;
  await new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
  });
}

/**
 * Start the persistent sidebar mount bridge.
 * Returns { stop(), status() }.
 */
export function startSidebarBridge({
  ipcDir,
  bundlePath = defaultBundlePath(),
  log = (msg) => console.error(`[ssh-ops-sidebar] ${msg}`)
} = {}) {
  if (!ipcDir) throw new Error("startSidebarBridge requires ipcDir");

  const abort = new AbortController();
  const state = { mounted: false, lastError: null, targetTitle: null, port: null };

  const loop = (async () => {
    while (!abort.signal.aborted) {
      let cdp = null;
      let contextId = null;
      const liveTokens = new Set();
      const fileTokens = new Set();

      try {
        if (!existsSync(bundlePath)) {
          state.lastError = `Bundle missing: ${bundlePath}`;
          await sleep(3000, abort.signal);
          continue;
        }
        const target = await discoverWindowTarget().catch(() => null);
        if (!target) {
          state.mounted = false;
          state.lastError = "No unique Antigravity window with DevToolsActivePort";
          await sleep(3000, abort.signal);
          continue;
        }

        const ws = new WebSocket(target.wsUrl);
        await new Promise((resolveOpen, rejectOpen) => {
          const timer = setTimeout(() => { ws.close(); rejectOpen(new Error("CDP connect timeout")); }, 4000);
          ws.onopen = () => { clearTimeout(timer); resolveOpen(); };
          ws.onerror = () => { clearTimeout(timer); rejectOpen(new Error("CDP connect failed")); };
        });

        cdp = new CdpSession(ws);
        const { frameTree } = await cdp.send("Page.getFrameTree");
        const isolated = await cdp.send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: WORLD_NAME
        });
        contextId = isolated?.executionContextId;
        if (!contextId) throw new Error("Isolated renderer world unavailable");

        // Ensure no duplicate instance exists in main or isolated world.
        const alreadyMounted = await cdp.eval(`Boolean(${WORKBENCH_API})`, contextId);
        const initialRows = await operation(ipcDir, "list").then((r) => r?.rows ?? [], () => []);

        if (!alreadyMounted) {
          const script = readFileSync(bundlePath, "utf8");
          const mountResult = await cdp.eval(
            `(async()=>{${script}\nreturn await SshOpsWorkbench.start("manage",${JSON.stringify(initialRows)})})()`,
            contextId
          );
          log(`mounted into "${target.title}" (port ${target.port}): ${mountResult}`);
        } else {
          await cdp.eval(`${WORKBENCH_API}?.refresh?.(${JSON.stringify(initialRows)})`, contextId);
          log(`reattached to existing workbench in "${target.title}"`);
        }

        state.mounted = true;
        state.lastError = null;
        state.targetTitle = target.title;
        state.port = target.port;

        let filePending = false;
        let fileReply = null;
        let opsPending = false;
        let opsReply = null;
        let pendingAction = false;
        let actionResult = null;
        let replies = [];
        let nextList = 0;
        let fastUntil = 0;
        let delay = 200;
        let data = initialRows;

        while (!abort.signal.aborted && ws.readyState === WebSocket.OPEN) {
          await sleep(delay, abort.signal);
          if (abort.signal.aborted || ws.readyState !== WebSocket.OPEN) break;

          if (Date.now() >= nextList || actionResult !== null) {
            data = await operation(ipcDir, "list").then((r) => r?.rows ?? null, () => null);
            nextList = Date.now() + 1000;
            const active = await cdp.eval(`${WORKBENCH_API}?.refresh?.(${JSON.stringify(data)})`, contextId);
            if (!active) break;
          }

          if (data) {
            const batch = (await cdp.eval(`${WORKBENCH_API}?.exchange?.(${JSON.stringify(replies)})`, contextId)) ?? [];
            for (const m of batch) {
              if (m.action === "close") liveTokens.delete(m.token);
            }
            for (const [token, r] of replies) {
              if (r?.ended) liveTokens.delete(token);
            }

            if (!filePending) {
              const job = await cdp.eval(`${WORKBENCH_API}?.fileStep?.(${JSON.stringify(fileReply)})`, contextId);
              fileReply = null;
              if (job?.msg?.action === "file") {
                filePending = true;
                fastUntil = Date.now() + 1000;
                operation(ipcDir, job.msg).then(
                  (result) => {
                    if (job.msg.request?.op === "leave") fileTokens.delete(job.msg.token);
                    fileReply = { id: job.id, result };
                  },
                  () => { fileReply = { id: job.id, result: { error: "failed" } }; }
                ).finally(() => { filePending = false; });
              }
            }

            if (!opsPending) {
              const opsJob = await cdp.eval(`${WORKBENCH_API}?.opsStep?.(${JSON.stringify(opsReply)})`, contextId);
              opsReply = null;
              if (opsJob?.msg?.action === "ops") {
                opsPending = true;
                fastUntil = Date.now() + 1000;
                operation(ipcDir, opsJob.msg).then(
                  (result) => { opsReply = { id: opsJob.id, result }; },
                  () => { opsReply = { id: opsJob.id, result: { ok: false, error: "failed" } }; }
                ).finally(() => { opsPending = false; });
              }
            }

            delay = Date.now() < fastUntil ? 15 : batch.length ? 40 : 200;
            replies = [];
            for (let i = 0; i < batch.length; i += 4) {
              replies.push(
                ...(await Promise.all(
                  batch.slice(i, i + 4).map(async (m) => [
                    m.token,
                    await operation(ipcDir, m).catch(() => ({ error: "failed" }))
                  ])
                ))
              );
            }
          }

          if (data && !pendingAction) {
            if (actionResult !== null) {
              await cdp.eval(`${WORKBENCH_API}?.complete?.(${JSON.stringify(actionResult)})`, contextId);
              actionResult = null;
            }
            const msg = await cdp.eval(`${WORKBENCH_API}?.take?.()`, contextId);
            if (
              msg &&
              typeof msg.key === "string" &&
              ["connect", "disconnect", "release", "reconnect", "terminal", "files"].includes(msg.action)
            ) {
              pendingAction = true;
              operation(ipcDir, { key: msg.key, action: msg.action }).then(
                (r) => {
                  if (r?.token) (msg.action === "files" ? fileTokens : liveTokens).add(r.token);
                  actionResult = r?.token ? { token: r.token } : r?.ok ? "ok" : (r?.error ?? "failed");
                },
                () => { actionResult = "failed"; }
              ).finally(() => { pendingAction = false; });
            }
          }
        }
      } catch (err) {
        state.mounted = false;
        state.lastError = err?.message ?? String(err);
      } finally {
        for (const token of fileTokens) {
          await operation(ipcDir, { action: "file", token, request: { op: "leave" } }).catch(() => {});
        }
        for (const token of liveTokens) {
          await operation(ipcDir, { action: "close", token }).catch(() => {});
        }
        if (cdp && abort.signal.aborted && contextId) {
          await cdp.eval(`${WORKBENCH_API}?.dispose?.()`, contextId).catch(() => {});
        }
        cdp?.close();
        state.mounted = false;
      }

      if (!abort.signal.aborted) {
        await sleep(1500, abort.signal);
      }
    }
  })();

  return {
    status: () => ({ ...state }),
    async stop() {
      abort.abort();
      await loop.catch(() => {});
    }
  };
}
