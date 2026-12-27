import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { OperatorApprovalGate } from "../src/mcp/approval-gate.js";
import { AntigravitySshApi } from "../src/client/mcp-api.js";
import { BrowserTransfers, browserTransferSchema } from "../src/service/browser-transfers.js";

import { startPoll } from "../src/client/poll.js";
import { startAgentConnectionPoll } from "../src/client/agent-connection-poll.js";
import { getSshUiSnapshot } from "../src/client/store.js";
import { refreshConnections } from "../src/client/panel/connections.js";

test("MCP upload preserves exclusive creation through validation", async () => {
  const api = new AntigravitySshApi({ async callServerTool({ arguments: { method, args } }) {
    assert.equal(method, "browserTransfer");
    const request = browserTransferSchema.parse(args);
    if (request.action === "upload") assert.equal(request.overwrite, false);
    const value = request.action === "upload" ? { id: crypto.randomUUID(), size: 1, chunkSize: 1 } : { offset: 1 };
    return { structuredContent: { ok: true, value } };
  } });
  await api.sftpUploadFile("test", "/sample", new Blob(["x"]), null, null, { overwrite: false });
});

test("approval decisions, cancellation and disposal clear their timers", async t => {
  const clear = t.mock.method(globalThis, "clearTimeout");
  const gate = new OperatorApprovalGate();
  for (const action of ["allow", "reject", "abort", "dispose"]) {
    const controller = new AbortController();
    const result = gate.request({ signal: controller.signal });
    const [entry] = gate.pending.values();
    assert.ok(entry.timer);
    if (action === "abort") controller.abort();
    else if (action === "dispose") gate.dispose();
    else gate.decide(entry.id, action);
    await result;
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === entry.timer));
    assert.equal(gate.list().length, 0);
  }
});

test("hook skips history when another writer owns the lock", t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "conversations.json");
  writeFileSync(file + ".lock", "");
  const run = spawnSync(process.execPath, ["hooks/ssh-ops-hook.mjs"], {
    env: { ...process.env, PLUGIN_DATA: dir },
    input: JSON.stringify({ hookEventName: "PreToolUse", conversationId: "busy",
      toolCall: { name: "call_mcp_tool", args: {
        ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_ops_open_terminal", Arguments: {}
      } } })
  });
  assert.equal(run.status, 0);
  assert.equal(JSON.parse(run.stdout).overwrite.Arguments._conversation_id, "busy");
  assert.ok(existsSync(file + ".lock"));
  assert.ok(!existsSync(file));
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test("poll serializes slow reads, backs off, resumes on focus and stops cleanly", async t => {
  const page = new EventTarget();
  page.hidden = false;
  globalThis.document = page;
  t.after(() => { delete globalThis.document; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = Promise.withResolvers();
  let calls = 0;
  const stop = startPoll(async () => {
    if (++calls === 1) await slow.promise;
    return false;
  }, 100, { idleMax: 400, hiddenMs: 1000 });
  t.mock.timers.tick(5000);
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 1);
  slow.resolve();
  await flush();
  t.mock.timers.tick(199);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 2);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(999);
  assert.equal(calls, 2);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 3);
  stop();
  await flush();
  page.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(5000);
  assert.equal(calls, 3);
});

test("batch list coalesces concurrent reads and releases failed requests", async () => {
  let count = 0;
  const api = new AntigravitySshApi({ async callServerTool() {
    if (++count === 1) throw new Error("offline");
    return { structuredContent: { ok: true, value: { tasks: [] } } };
  } });
  await assert.rejects(Promise.all([api.batchTaskList(), api.batchTaskList()]), /offline/);
  assert.equal(count, 1);
  assert.deepEqual(await api.batchTaskList(), { tasks: [] });
  assert.equal(count, 2);
});

test("one list poll keeps the global binding separate from the conversation pin", async t => {
  const requests = [];
  const api = { async list(request) {
    requests.push(request);
    return { connections: [{ connectionId: "A", agentSession: true }], activeConnectionId: "A",
      pinnedConnectionId: "A", globalActiveConnectionId: "B" };
  } };
  let target;
  const stop = startAgentConnectionPoll(api, "chat", { current: 0 }, update => { target = update(target); });
  t.after(stop);
  await flush();
  assert.deepEqual(requests, [{ conversationId: "chat", includeSidebarPreference: true }]);
  assert.deepEqual(target, { conversationId: "chat", connectionId: "A" });
  assert.equal(getSshUiSnapshot().activeConnectionId, "B");
  assert.equal(getSshUiSnapshot().connections[0].connectionId, "A");
});

test("older connection snapshots cannot undo a manual refresh", async () => {
  const slow = Promise.withResolvers();
  let count = 0;
  const api = { list: () => ++count === 1 ? slow.promise : { connections: [], activeConnectionId: "new" } };
  const old = refreshConnections(api);
  await refreshConnections(api);
  slow.resolve({ connections: [], activeConnectionId: "old" });
  await old;
  assert.equal(getSshUiSnapshot().activeConnectionId, "new");
});

test("idle transfers expire, close handles and remove only their own temporary files", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closed = [], removed = [];
  const sftp = {
    open(path, flags, mode, cb) { assert.equal(flags, "wx"); cb(null, path); },
    close(handle, cb) { closed.push(handle); cb(null); }
  };
  const transfers = new BrowserTransfers({
    resolveConnection: () => ({ ok: true, connection: {} }),
    requireSftp: async () => ({ ok: true, sftp }),
    sftpDeadline: p => p,
    sftpCall: (_, fn) => new Promise((resolve, reject) => fn((err, val) => err ? reject(err) : resolve(val))),
    removeSftpPartial: async (_, path) => { removed.push(path); }
  });
  const start = await transfers.request({ action: "upload", connectionId: "x", path: "/dir/original", size: 42, overwrite: true });
  t.mock.timers.tick(120000);
  await flush();
  assert.deepEqual(removed, [`/dir/.agy-upload-${start.value.id}.tmp`]);
  assert.deepEqual(closed, removed);
  assert.equal(transfers.entries.size, 0);
});

test("cancelled downloads abort the writable and never finalize a partial file", async () => {
  const controller = new AbortController();
  const actions = [];
  const api = new AntigravitySshApi({ async callServerTool({ arguments: { args } }) {
    actions.push(args.action);
    const value = args.action === "download" ? { id: crypto.randomUUID(), size: 2, chunkSize: 1 } : { offset: 1, data: "eA==" };
    return { structuredContent: { ok: true, value } };
  } });
  let aborted = false;
  const destination = { async createWritable() { return {
    async write() { controller.abort(); }, async abort() { aborted = true; }, async close() { assert.fail("unexpected commit"); }
  }; } };
  await assert.rejects(api.sftpDownloadFile("id", "/sample", destination, null, controller.signal), { name: "AbortError" });
  assert.ok(aborted);
  assert.deepEqual(actions, ["download", "chunk", "cancel"]);
});
