import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { handleAppOnlyTool } from "../src/mcp/app-tools.js";
import { TerminalMethods } from "../src/service/terminal.js";
import { ExecMethods } from "../src/service/exec.js";
import { ExecPolicyMethods } from "../src/service/exec-policy.js";
import { buildCwdAwareCommand, EXEC_CWD_MARKER } from "../src/exec-cwd.js";
import { ShellIntegrationTracker, SHELL_FAMILY_PROBE, SHELL_INTEGRATION_ZSH_COMMAND } from "../src/shell-integration.js";
import { OperatorApprovalGate } from "../src/mcp/approval-gate.js";
import { AntigravitySshApi } from "../src/client/mcp-api.js";
import { BrowserTransfers, browserTransferSchema } from "../src/service/browser-transfers.js";
import { TransferTasks } from "../src/transfer-tasks.js";
import { formatEta } from "../src/client/files/helpers.js";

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

test("formatEta formats seconds, minutes, and hours cleanly", () => {
  assert.equal(formatEta(0.2), "1s");
  assert.equal(formatEta(59), "59s");
  assert.equal(formatEta(60), "1m");
  assert.equal(formatEta(90), "1m 30s");
  assert.equal(formatEta(3600), "1h");
  assert.equal(formatEta(3660), "1h 1m");
});

test("transfer journal reclaims dead locks and never deletes a live foreign lock", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-journal-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journalPath = join(dir, "transfers.json");
  const lockPath = `${journalPath}.lock`;

  const dead = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(dead.pid);
  writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, token: "stale", createdAt: Date.now() }));
  const tasks = new TransferTasks({ journalPath });
  const task = tasks.start({
    identity: '["host",22,"user",null,[]]',
    source: "/local/a.bin",
    target: "/remote/a.bin",
    partial: "/remote/.a.bin.part",
    total: 100,
    checkpoint: 0,
    digest: "abc"
  });
  await tasks.persist();
  assert.ok(!existsSync(lockPath));
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8"))[0].id, task.id);

  // Spawn a live sibling process holding both the lock file and an active journal entry.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const foreignLock = JSON.stringify({ pid: child.pid, token: "foreign-token", createdAt: Date.now() });
  writeFileSync(lockPath, foreignLock);

  const contender = new TransferTasks({ journalPath });
  contender.start({
    identity: '["host",22,"user",null,[]]',
    source: "/local/b.bin",
    target: "/remote/b.bin",
    partial: "/remote/.b.bin.part",
    total: 200,
    checkpoint: 0,
    digest: "def"
  });
  const pending = contender.persist();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(readFileSync(lockPath, "utf8"), foreignLock);

  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  await pending;
  assert.ok(!existsSync(lockPath));
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).length, 2);
});

test("transfer journal refuses to overwrite an active transfer owned by another live process", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-journal-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journalPath = join(dir, "transfers.json");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });

  const sharedId = "shared-active-id";
  writeFileSync(journalPath, JSON.stringify([{
    id: sharedId,
    identity: '["host",22,"user",null,[]]',
    source: "/local/a.bin",
    target: "/remote/a.bin",
    partial: "/remote/.a.bin.part",
    total: 100,
    checkpoint: 10,
    digest: "abc",
    status: "running",
    ownerPid: child.pid,
    ownerToken: "other-owner"
  }]));

  const tasks = new TransferTasks({ journalPath });
  tasks.ownedIds.add(sharedId);
  tasks.entries.set(sharedId, { id: sharedId, status: "cancelled" });
  await assert.rejects(tasks.persist(), /Transfer is active in another SSH Ops process/);
  assert.ok(!existsSync(`${journalPath}.lock`));
});

test("transfer checkpoints coalesce over interval and flush immediately at 4 MiB", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-journal-cp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journalPath = join(dir, "transfers.json");
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const tasks = new TransferTasks({ journalPath });
  const saves = [];
  const origPersist = tasks.persist.bind(tasks);
  tasks.persist = () => {
    saves.push(tasks.entries.get(task.id).checkpoint);
    return origPersist();
  };
  const task = tasks.start({
    identity: '["host",22,"user",null,[]]',
    source: "/local/big.bin",
    target: "/remote/big.bin",
    partial: "/remote/.big.bin.part",
    total: 10 * 1024 * 1024,
    checkpoint: 0,
    digest: "xyz"
  });
  tasks.beginAttempt(task);
  tasks.progress(task, 1024);
  tasks.progress(task, 2048);
  assert.equal(saves.length, 0);
  t.mock.timers.tick(1999);
  assert.equal(saves.length, 0);
  t.mock.timers.tick(1);
  await flush();
  await tasks.writeQueue;
  assert.deepEqual(saves, [2048]);
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8"))[0].checkpoint, 2048);

  tasks.progress(task, 2048 + 4 * 1024 * 1024);
  await flush();
  await tasks.writeQueue;
  assert.deepEqual(saves, [2048, 2048 + 4 * 1024 * 1024]);
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8"))[0].checkpoint, 2048 + 4 * 1024 * 1024);
});

test("transfer persist preserves completions and removals recorded during async rename", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-journal-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journalPath = join(dir, "transfers.json");
  const tasks = new TransferTasks({ journalPath });
  const task = tasks.start({
    identity: '["host",22,"user",null,[]]',
    source: "/local/race.bin",
    target: "/remote/race.bin",
    partial: "/remote/.race.bin.part",
    total: 100,
    checkpoint: 50,
    digest: "race"
  });

  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const origReplace = tasks.replaceJournal.bind(tasks);
  let intercepted = false;
  tasks.replaceJournal = async (records) => {
    if (!intercepted) {
      intercepted = true;
      started.resolve();
      await gate.promise;
    }
    return origReplace(records);
  };

  const first = tasks.persist();
  await started.promise;
  // Task completes and another stale ID is removed while the snapshot rename is in flight.
  task.status = "done";
  tasks.removedIds.add("late-removal");
  gate.resolve();
  await first;

  assert.ok(tasks.ownedIds.has(task.id));
  assert.ok(tasks.removedIds.has("late-removal"));
  await tasks.persist();
  assert.ok(!tasks.ownedIds.has(task.id));
  assert.ok(!tasks.removedIds.has("late-removal"));
  assert.deepEqual(JSON.parse(readFileSync(journalPath, "utf8")), []);
});

test("checkInteractiveReady allows explicit sessionId even with extra PTYs and reports exact causes", () => {
  const terminal = new TerminalMethods();
  const s1 = { id: "s1", connectionId: "c1", ownerConversationId: "conv-a", exited: null, stream: {}, inputKnown: true, inputLine: "" };
  const s2 = { id: "s2", connectionId: "c1", ownerConversationId: "conv-b", exited: null, stream: {}, inputKnown: true, inputLine: "" };
  const s3 = { id: "s3", connectionId: "c1", ownerConversationId: "conv-a", exited: null, stream: {}, inputKnown: true, inputLine: "" };
  const s4 = { id: "s4", connectionId: "c1", ownerConversationId: null, exited: null, stream: {}, inputKnown: true, inputLine: "" };
  const conn = { dead: false, closing: false, sessions: new Set(["s1", "s2", "s3", "s4"]) };
  terminal.sessions = new Map([["s1", s1], ["s2", s2], ["s3", s3], ["s4", s4]]);
  terminal.connections = new Map([["c1", conn]]);

  // Other PTYs on the same connection (other conversation, same conversation, or unowned/agent)
  // are independent channels and must not block cd on an explicit target sessionId.
  assert.equal(terminal.checkInteractiveReady("s1"), null);
  assert.equal(terminal.checkInteractiveReady("s4"), null);

  // Unknown input state returns a specific hint instead of the generic message.
  s1.inputKnown = false;
  assert.match(terminal.checkInteractiveReady("s1").message, /输入状态待确认/);

  // Non-empty draft returns draft guidance.
  s1.inputKnown = true;
  s1.inputLine = "ls -la";
  assert.match(terminal.checkInteractiveReady("s1").message, /未提交的输入草稿/);

  // Closed session reports disconnected/exited.
  s1.exited = { code: 0 };
  assert.match(terminal.checkInteractiveReady("s1").message, /已退出或连接已断开/);
});

const cdRequest = { sessionId: "panel", path: "/opt" };
const multipleShells = "ssh_exec: multiple interactive shells match this connection; continuing from the login directory\n";
const busyShell = "ssh_exec: interactive shell is busy or non-interactive; continuing from the login directory candidates: bash(42 pgrp=42 tpgid=99)\n";

function interactiveFixture({ shared = true, stderr = multipleShells, stdout = EXEC_CWD_MARKER + "\n" } = {}) {
  const terminal = new TerminalMethods();
  const writes = [];
  const probes = [];
  const conn = { client: {}, sessions: new Set(shared ? ["agent", "panel"] : ["panel"]) };
  terminal.connections = new Map([["c1", conn]]);
  terminal.sessions = new Map([...conn.sessions].map(id => [id, {
    id, connectionId: "c1", exited: null, inputKnown: true, inputLine: "", inputRevision: 0,
    shellIntegration: new ShellIntegrationTracker(),
    stream: { write: text => writes.push([id, text]) }
  }]));
  terminal.pinnedTarget = () => undefined;
  terminal.updateInputMirror = ExecPolicyMethods.prototype.updateInputMirror;
  terminal.resolveLoginShell = ExecMethods.prototype.resolveLoginShell;
  const probe = { exitCode: 0, stdout, stderr };
  terminal.collectExecOutput = async (client, command, timeout) => {
    if (command === "echo $SHELL") return { exitCode: 0, stdout: "Welcome\n/bin/bash\n" };
    probes.push({ client, command, timeout });
    return probe;
  };
  return { terminal, conn, panel: terminal.sessions.get("panel"), writes, probes, probe };
}

test("Files cd writes only to the requested PTY on a shared transport without OSC 133", async () => {
  const { terminal, conn, writes, probes } = interactiveFixture();
  terminal.sessions.get("agent").shellIntegration.feed("\x1b]133;C\x07");
  assert.equal((await terminal.changeDirectory(cdRequest)).ok, true);
  assert.deepEqual(probes, [{ client: conn.client, command: buildCwdAwareCommand(":"), timeout: 5000 }]);
  assert.deepEqual(writes, [["panel", "cd -- '/opt'\r"]]);
});

test("Files cd tolerates login noise and a completed probe without /proc", async () => {
  for (const encoded of ["", Buffer.from("/home/test\n").toString("base64")]) {
    const { terminal, writes } = interactiveFixture({ shared: false, stderr: "", stdout: "Welcome\n" + EXEC_CWD_MARKER + encoded + "\n" });
    assert.equal((await terminal.changeDirectory({ ...cdRequest, path: "/it's here" })).ok, true);
    assert.deepEqual(writes, [["panel", "cd -- '/it'\\''s here'\r"]]);
  }
});

test("single-shell status 3 blocks both cd and shell integration even when exec exits zero", async () => {
  for (const action of ["changeDirectory", "enableShellIntegration"]) {
    const { terminal, writes } = interactiveFixture({ shared: false, stderr: busyShell });
    const result = await terminal[action](cdRequest);
    assert.equal(result.error?.code, "terminal-busy");
    assert.deepEqual(writes, []);
  }
});

test("Files cd refuses unknown input, drafts, and unsupported login shells before probing", async () => {
  for (const input of [{ inputKnown: false }, { inputLine: "echo draft" }, { exited: { code: 0 } }]) {
    const { terminal, panel, writes, probes } = interactiveFixture();
    Object.assign(panel, input);
    assert.equal((await terminal.changeDirectory(cdRequest)).error?.code, "terminal-not-ready");
    assert.deepEqual([probes, writes], [[], []]);
  }
  const { terminal, conn, writes, probes } = interactiveFixture();
  conn.loginShell = "fish";
  assert.equal((await terminal.changeDirectory(cdRequest)).error?.code, "unsupported-shell");
  assert.deepEqual([probes, writes], [[], []]);
});

test("cd and integration recheck the target, input revision, client and OSC after probing", async () => {
  for (const action of ["changeDirectory", "enableShellIntegration"]) {
    for (const change of ["revision", "client", "session", "draft", "running"]) {
      const { terminal, panel, conn, writes, probe } = interactiveFixture();
      conn.loginShell = "bash";
      terminal.collectExecOutput = async () => {
        if (change === "revision") panel.inputRevision++;
        if (change === "client") conn.client = {};
        if (change === "session") terminal.sessions.set(panel.id, { ...panel });
        if (change === "draft") panel.inputLine = "pending";
        if (change === "running") panel.shellIntegration.feed("\x1b]133;C\x07");
        return probe;
      };
      const result = await terminal[action](cdRequest);
      assert.equal(result.error?.code, change === "running" ? "terminal-busy" : "terminal-changed", action + " " + change);
      assert.deepEqual(writes, []);
    }
  }
});

test("Files cd blocks OSC 133 C and full-screen programs even if another shell supplies a cwd", async () => {
  const { terminal, panel, writes } = interactiveFixture({ stdout: EXEC_CWD_MARKER + "Lwo=\n", stderr: "" });
  panel.shellIntegration.feed("\x1b]133;").feed("C\x07");
  assert.equal((await terminal.changeDirectory(cdRequest)).error?.code, "terminal-busy");
  panel.shellIntegration.feed("\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07");
  panel.shellIntegration.feed("\x1b[?10").feed("49h");
  assert.equal((await terminal.changeDirectory(cdRequest)).error?.code, "terminal-busy");
  assert.deepEqual(writes, []);
  panel.shellIntegration.feed("\x1b[?1049l");
  assert.equal((await terminal.changeDirectory(cdRequest)).ok, true);
  assert.deepEqual(writes, [["panel", "cd -- '/opt'\r"]]);
});

test("Files cd clears commandRunning when PS1 emits OSC 133 C before prompt marker B", async () => {
  const { terminal, panel, writes } = interactiveFixture();
  // Exact login stream shape observed on Alibaba Cloud Linux with PS1-injected OSC 133 hooks.
  panel.shellIntegration.feed(
    "\x1b]133;C\x07\x1b]133;C\x07\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;C\x07" +
    "\x1b[?2004h\x1b]0;root@host: ~\x07root@host:~# \x1b]133;B\x07"
  );
  assert.equal(panel.shellIntegration.commandRunning, false);
  assert.equal((await terminal.changeDirectory(cdRequest)).ok, true);
  assert.deepEqual(writes, [["panel", "cd -- '/opt'\r"]]);
});

test("openSession deduplicates concurrent calls for the same conversationId", async () => {
  let shellCalls = 0;
  const terminal = new TerminalMethods();
  terminal.ensureAlive = async () => true;
  terminal.requireProfileTable = () => new Map();
  terminal.log = () => {};
  const conn = {
    id: "c1",
    sessions: new Set(),
    client: {
      shell(_opts, cb) {
        shellCalls += 1;
        const stream = { on() {}, end() {} };
        setTimeout(() => cb(null, stream), 20);
      }
    }
  };
  terminal.connections = new Map([["c1", conn]]);
  terminal.sessions = new Map();
  terminal.exitedSessions = new Map();

  const [first, second] = await Promise.all([
    terminal.openSession({ connectionId: "c1", conversationId: "conv-1", cols: 80, rows: 24 }, false),
    terminal.openSession({ connectionId: "c1", conversationId: "conv-1", cols: 80, rows: 24 }, false)
  ]);
  assert.equal(shellCalls, 1);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.value.sessionId, second.value.sessionId);
  assert.equal(second.value.reused, true);
  assert.equal(conn.sessions.size, 1);
});

test("Files cd fails closed on failed, incomplete or missing probe output", async () => {
  for (const failure of [
    { timedOut: true }, { truncated: true }, { streamError: true }, { exitCode: 125 },
    { stdout: "Welcome\n" }, { stdout: EXEC_CWD_MARKER }, { stdout: EXEC_CWD_MARKER + "invalid\n" }
  ]) {
    const { terminal, probe, writes } = interactiveFixture();
    Object.assign(probe, failure);
    assert.equal((await terminal.changeDirectory(cdRequest)).ok, false);
    assert.deepEqual(writes, []);
  }
});

test("shell integration checks readiness and selects zsh in a single shared-transport probe", async () => {
  const { terminal, probe, probes, writes } = interactiveFixture();
  probe.stdout += "DSHSHELL:5.9:END";
  assert.equal((await terminal.enableShellIntegration(cdRequest)).ok, true);
  assert.deepEqual(probes.map(p => p.command), [buildCwdAwareCommand(SHELL_FAMILY_PROBE)]);
  assert.deepEqual(writes, [["panel", SHELL_INTEGRATION_ZSH_COMMAND + "\r"]]);
});

test("BrowserTransfers archives directories to tar.gz and always cleans up the temporary archive", async () => {
  const payload = Buffer.from("archived-folder-bytes");
  const digest = createHash("sha256").update(payload).digest("hex");
  const commands = [];
  const removed = [];
  const sftp = {
    stat(path, cb) {
      if (path === "/mnt") cb(null, { mode: 0o040755, size: 4096, mtime: 1 });
      else if (path === "/dev/null") cb(null, { mode: 0o020666, size: 0, mtime: 1 });
      else cb(Object.assign(new Error("missing"), { code: 2 }));
    },
    open(path, _flags, cb) { cb(null, { path }); },
    fstat(_handle, cb) { cb(null, { mode: 0o100600, size: payload.length, mtime: 42 }); },
    read(_handle, buffer, offset, length, position, cb) {
      payload.copy(buffer, offset, position, position + length);
      cb(null, length);
    },
    close(_handle, cb) { cb(null); }
  };
  let packResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  const conn = { id: "c1", client: {}, closing: false };
  const transfers = new BrowserTransfers({
    resolveConnection: () => ({ ok: true, connection: conn }),
    requireSftp: async () => ({ ok: true, sftp }),
    sftpDeadline: (p) => p,
    sftpCall: (_ch, fn) => new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res)))),
    collectExecOutput: async (_client, cmd) => { commands.push(cmd); return packResult; },
    removeSftpPartial: async (_ch, path) => { removed.push(path); },
    log: () => {}
  });

  // Happy path: download directory -> tar.gz -> chunk -> finish -> remote temp removed.
  const opened = await transfers.request({ action: "download", connectionId: "c1", path: "/mnt" });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.filename, "mnt.tar.gz");
  assert.equal(opened.value.archive, true);
  assert.match(commands[0], /tar -czf '\/tmp\/\.agy-download-.*\.tar\.gz' -C '\/' -- 'mnt'/);
  const chunk = await transfers.request({ action: "chunk", id: opened.value.id, offset: 0 });
  assert.equal(chunk.ok, true);
  assert.deepEqual(Buffer.from(chunk.value.data, "base64"), payload);
  const finished = await transfers.request({ action: "finish", id: opened.value.id, digest });
  assert.equal(finished.ok, true);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^\/tmp\/\.agy-download-.*\.tar\.gz$/);

  // Missing tar returns clear error and still cleans up temporary path.
  packResult = { exitCode: 127, stdout: "", stderr: "__AGY_NO_TAR__", timedOut: false };
  const noTar = await transfers.request({ action: "download", connectionId: "c1", path: "/mnt" });
  assert.equal(noTar.ok, false);
  assert.match(noTar.error.message, /未安装 tar/);
  assert.equal(removed.length, 2);

  // Non-regular, non-directory files return localized error.
  const special = await transfers.request({ action: "download", connectionId: "c1", path: "/dev/null" });
  assert.equal(special.ok, false);
  assert.match(special.error.message, /仅支持下载普通文件或文件夹/);
});

function localTransferApi(service, savePicker) {
  return new AntigravitySshApi({
    callServerTool({ name, arguments: args }) {
      assert.equal(name, "ssh_ops_ui_local_transfer");
      return handleAppOnlyTool({ name, args, service, savePicker });
    }
  });
}

test("pick_save passes the basename as argv, distinguishes cancellation and rejects unsafe paths", async () => {
  const suggestedName = 'Report "April" 1.tar.gz';
  const picker = { platform: "darwin", run: async (file, args, options) => {
    assert.equal(file, "/usr/bin/osascript");
    assert.deepEqual([args[0], ...args.slice(2)], ["-e", "--", suggestedName]);
    assert.match(args[1], /on run argv[\s\S]*choose file name.*default name \(item 1 of argv\)/);
    assert.ok(!args[1].includes(suggestedName));
    assert.equal(options.timeout, 120000);
    return { stdout: "/tmp/renamed file.tar.gz\n" };
  } };
  const api = localTransferApi(null, picker);
  const pick = () => api.pickSavePath({ suggestedName });
  assert.deepEqual(await pick(), { cancelled: false, path: "/tmp/renamed file.tar.gz" });
  for (const error of [{ code: -128 }, { stderr: "execution error: (-128)" }, new Error("User canceled")]) {
    picker.run = async () => { throw error; };
    assert.deepEqual(await pick(), { cancelled: true });
  }
  picker.run = async () => { throw new Error("permission denied"); };
  await assert.rejects(pick(), { code: "pick-save-failed" });
  picker.run = async () => ({ stdout: "relative\n" });
  await assert.rejects(pick(), { code: "invalid-path" });
  for (const name of [undefined, 2, "", "  ", ".", "..", "../bad", "a\\b", "a\0b", "bad\nname"]) {
    await assert.rejects(api.pickSavePath({ suggestedName: name }), { code: "invalid-arguments" });
  }
  picker.platform = "linux";
  await assert.rejects(pick(), { code: "unsupported-platform" });
});

test("local transfers validate arguments before opening a connection", async () => {
  const api = localTransferApi(null);
  const valid = { connectionId: "c1", localPath: "/tmp/result", remotePath: "/remote" };
  for (const invalid of [{ connectionId: " " }, { remotePath: null }, { localPath: "relative" }, { overwrite: "false" }]) {
    await assert.rejects(api.localDownload({ ...valid, ...invalid }), { code: "invalid-arguments" });
    await assert.rejects(api.localUpload({ ...valid, ...invalid }), { code: "invalid-arguments" });
  }
});

test("local directory download streams to disk, honors overwrite and cleans both temporary files on errors", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agy-local-download-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from("archive contents");
  const packed = [], removed = [], reads = [];
  let packResult = { exitCode: 0 }, failRead = false;
  const sftp = {
    stat(path, cb) {
      cb(null, { mode: path === "/special" ? 0o020666 : path === "/file" ? 0o100644 : 0o040755 });
    },
    createReadStream(path) {
      reads.push(path);
      return Readable.from((async function* () {
        yield payload.subarray(0, 3);
        if (failRead) throw new Error("interrupted");
        yield payload.subarray(3);
      })());
    },
    unlink(path, cb) { removed.push(path); cb(null); }
  };
  const service = {
    resolveConnection: () => ({ ok: true, connection: { client: {} } }),
    requireSftp: async () => ({ ok: true, sftp }),
    collectExecOutput: async (_, cmd, timeout) => {
      assert.equal(timeout, 120000);
      assert.match(cmd, /command -v tar.*umask 077 && tar -czf .* -C '\/var' -- 'logs'/);
      packed.push(cmd.match(/\/tmp\/\.agy-download-[a-f0-9-]{36}\.tar\.gz/)[0]);
      return packResult;
    },
    removeSftpPartial: async (channel, path) => { assert.equal(channel.sftp, sftp); removed.push(path); }
  };
  const api = localTransferApi(service);
  const request = { connectionId: "c1", remotePath: "/var/logs/", localPath: dir };
  const target = join(dir, "logs.tar.gz");
  const result = await api.localDownload(request);
  assert.deepEqual(result, {
    localPath: target, remotePath: request.remotePath, bytes: payload.length,
    sha256: createHash("sha256").update(payload).digest("hex"), archive: true
  });
  assert.deepEqual(readFileSync(target), payload);
  assert.deepEqual(reads, packed);
  assert.deepEqual(removed, packed);
  await assert.rejects(api.localDownload(request), { code: "file-exists" });
  await assert.rejects(api.localDownload({ ...request, remotePath: "/special" }), /仅支持下载普通文件或文件夹/);
  assert.equal(packed.length, 1);

  const localPath = join(dir, "nested", "custom.tgz");
  const chosen = { ...request, localPath, overwrite: true };
  assert.equal((await api.localDownload(chosen)).localPath, localPath);
  assert.deepEqual(readFileSync(localPath), payload);
  writeFileSync(localPath, "original");
  failRead = true;
  await assert.rejects(api.localDownload(chosen), /interrupted/);
  assert.equal(readFileSync(localPath, "utf8"), "original");
  assert.deepEqual(readdirSync(join(dir, "nested")), ["custom.tgz"]);
  delete service.removeSftpPartial;
  packResult = { timedOut: true };
  await assert.rejects(api.localDownload(chosen), /打包文件夹超时/);
  packResult = { exitCode: 127, stderr: "__AGY_NO_TAR__" };
  await assert.rejects(api.localDownload(chosen), /未安装 tar/);
  assert.equal(reads.length, 3);
  assert.equal(packed.length, 5);
  assert.deepEqual(removed, packed);
  assert.equal(readFileSync(localPath, "utf8"), "original");

  failRead = false;
  const file = await api.localDownload({ ...request, remotePath: "/file" });
  assert.equal(file.localPath, join(dir, "file"));
  assert.equal(file.archive, undefined);
  assert.equal(reads.at(-1), "/file");
  assert.deepEqual(readdirSync(dir).sort(), ["file", "logs.tar.gz", "nested"]);
});
