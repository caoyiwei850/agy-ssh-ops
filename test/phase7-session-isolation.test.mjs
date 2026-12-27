import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createSshOpsService } from "../src/index.js";
import { executeModelTool } from "../src/mcp/tool-bridge.js";
import { openSessionRequestSchema, readRequestSchema, connectionInfoSchema } from "../src/schemas.js";
import {
  hydrateView,
  isConnectionShownElsewhere,
  openInView,
  resetPaneSessions,
  viewSession
} from "../src/client/pane-selection.js";

function makeFakeStream() {
  const stream = new EventEmitter();
  stream.written = [];
  stream.write = (data) => { stream.written.push(String(data)); };
  stream.end = () => { stream.emit("close", 0); };
  stream.setWindow = () => {};
  return stream;
}

function makeFakeClient() {
  const client = {
    execCalls: [],
    shell(opts, cb) {
      const s = makeFakeStream();
      queueMicrotask(() => cb(null, s));
    },
    exec(cmd, opts, cb) {
      const s = makeFakeStream();
      s.stderr = new EventEmitter();
      client.execCalls.push(cmd);
      queueMicrotask(() => {
        cb(null, s);
        queueMicrotask(() => {
          if (cmd === "echo $SHELL") {
            s.emit("data", Buffer.from("/bin/bash\n"));
            s.emit("close", 0);
            return;
          }
          const marker = cmd.includes("MARKER_A") ? "OUT_FROM_A" : cmd.includes("MARKER_B") ? "OUT_FROM_B" : "OUT_FROM_C";
          s.emit("data", Buffer.from(`${marker}\n`));
          s.emit("close", 0);
        });
      });
    },
    end() {}
  };
  return client;
}

function runHook(dataDir, payload) {
  const hookPath = resolve(import.meta.dirname, "..", "hooks", "ssh-ops-hook.mjs");
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [hookPath], {
      env: { ...process.env, PLUGIN_DATA: dataDir },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.on("exit", (code) => {
      if (code !== 0) {
        rejectOut(new Error(`hook exited ${code}: ${stderr}`));
        return;
      }
      resolveOut(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test("Phase 7: attach cursor reads keep full output across concurrent panes with bounded tail", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-phase7-attach-"));
  const service = await createSshOpsService({
    dataDir,
    config: { streamAttachTailBytes: 128, maxBufferBytes: 1024, sessionLogEnabled: false }
  });
  try {
    const conn = {
      connectionId: "c-attach",
      host: "127.0.0.1",
      port: 22,
      username: "root",
      client: makeFakeClient(),
      sessions: new Set(),
      tunnels: new Map(),
      dead: false,
      closing: false
    };
    service.connections.set(conn.connectionId, conn);

    const open = await service.openSession({ connectionId: conn.connectionId, cols: 80, rows: 24 });
    assert.equal(open.ok, true);
    const sessionId = open.value.sessionId;
    const session = service.sessions.get(sessionId);

    // Dual concurrent attach reads must both receive the exact same data and offsets
    service.appendSessionOutput(session, "CMD1_FULL\n");
    const a1 = await service.read({ sessionId, timeoutMs: 50, attach: true });
    const b1 = await service.read({ sessionId, timeoutMs: 50, attach: true });
    assert.equal(Buffer.from(a1.value.data, "base64").toString("utf8"), "CMD1_FULL\n");
    assert.equal(Buffer.from(b1.value.data, "base64").toString("utf8"), "CMD1_FULL\n");
    assert.equal(a1.value.startOffset, 0);
    assert.equal(a1.value.offset, 10);
    assert.equal(b1.value.offset, 10);

    service.appendSessionOutput(session, "CMD2_NEXT\n");
    const b2 = await service.read({ sessionId, timeoutMs: 50, after: b1.value.offset });
    const a2 = await service.read({ sessionId, timeoutMs: 50, after: a1.value.offset });
    assert.equal(Buffer.from(a2.value.data, "base64").toString("utf8"), "CMD2_NEXT\n");
    assert.equal(Buffer.from(b2.value.data, "base64").toString("utf8"), "CMD2_NEXT\n");

    // Cold attach stays bounded by streamAttachTailBytes
    service.appendSessionOutput(session, "X".repeat(400));
    const tail = await service.read({ sessionId, timeoutMs: 50, attach: true });
    const tailText = Buffer.from(tail.value.data, "base64").toString("utf8");
    assert.ok(Buffer.byteLength(tailText, "utf8") <= 128);
    assert.ok(tail.value.startOffset > 0);
    assert.equal(tail.value.offset - tail.value.startOffset, tailText.length);

    // Schema accepts new fields
    assert.equal(readRequestSchema.safeParse({ sessionId, timeoutMs: 300, attach: true }).success, true);
    assert.equal(openSessionRequestSchema.safeParse({ connectionId: "c1", conversationId: "conv-1", adoptSessionId: "s1" }).success, true);
  } finally {
    await service.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 7: per-conversation PTY sessions isolate ssh_exec echo and ssh_write", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-phase7-iso-"));
  const service = await createSshOpsService({ dataDir, config: { sessionLogEnabled: false } });
  try {
    const client = makeFakeClient();
    const conn = {
      connectionId: "c-iso",
      host: "10.0.0.1",
      port: 22,
      username: "root",
      client,
      sessions: new Set(),
      tunnels: new Map(),
      dead: false,
      closing: false
    };
    service.connections.set(conn.connectionId, conn);

    // Unowned initial session adopted by convA (zero extra PTY created)
    const initial = await service.openSession({ connectionId: "c-iso", cols: 80, rows: 24 });
    const s1 = initial.value.sessionId;
    const adopted = await service.openSession({ connectionId: "c-iso", conversationId: "conv-A", adoptSessionId: s1 });
    assert.equal(adopted.value.sessionId, s1);
    assert.equal(adopted.value.reused, true);

    // Re-calling openSession for convA is idempotent
    const reusedA = await service.openSession({ connectionId: "c-iso", conversationId: "conv-A" });
    assert.equal(reusedA.value.sessionId, s1);
    assert.equal(reusedA.value.reused, true);

    // convB gets its own dedicated PTY session on the same SSH connection
    const openB = await service.openSession({ connectionId: "c-iso", conversationId: "conv-B" });
    const s2 = openB.value.sessionId;
    assert.notEqual(s2, s1);

    // list() exposes sessionOwners and matches schema
    const listed = await service.list();
    assert.equal(listed.ok, true);
    assert.equal(connectionInfoSchema.safeParse(listed.value.connections[0]).success, true);
    assert.deepEqual(listed.value.connections[0].sessionOwners, { [s1]: "conv-A", [s2]: "conv-B" });

    const execTool = service.ctx.tools.list().find((t) => t.name === "ssh_exec");
    const writeTool = service.ctx.tools.list().find((t) => t.name === "ssh_write");
    assert.ok(execTool && writeTool);

    // Execute in convA -> echoed only to s1
    const resA = await executeModelTool({
      ctx: service.ctx,
      tool: execTool,
      args: { connection_id: "c-iso", command: "echo MARKER_A" },
      conversationId: "conv-A"
    });
    assert.equal(resA.isError, undefined);
    const outA1 = Buffer.from((await service.read({ sessionId: s1, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8");
    const outB1 = Buffer.from((await service.read({ sessionId: s2, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8");
    assert.match(outA1, /OUT_FROM_A/);
    assert.equal(outB1, "");

    // Execute in convB -> echoed only to s2
    await executeModelTool({
      ctx: service.ctx,
      tool: execTool,
      args: { connection_id: "c-iso", command: "echo MARKER_B" },
      conversationId: "conv-B"
    });
    const outA2 = Buffer.from((await service.read({ sessionId: s1, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8");
    const outB2 = Buffer.from((await service.read({ sessionId: s2, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8");
    assert.doesNotMatch(outA2, /OUT_FROM_B/);
    assert.match(outB2, /OUT_FROM_B/);

    // Execute in convC (no session opened) -> succeeds without polluting s1 or s2
    const resC = await executeModelTool({
      ctx: service.ctx,
      tool: execTool,
      args: { connection_id: "c-iso", command: "echo MARKER_C" },
      conversationId: "conv-C"
    });
    assert.equal(resC.isError, undefined);
    assert.doesNotMatch(Buffer.from((await service.read({ sessionId: s1, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8"), /OUT_FROM_C/);
    assert.doesNotMatch(Buffer.from((await service.read({ sessionId: s2, timeoutMs: 20, attach: true })).value.data, "base64").toString("utf8"), /OUT_FROM_C/);

    // ssh_write routes only to owning conversation's PTY and rejects convC
    const writeA = await executeModelTool({
      ctx: service.ctx,
      tool: writeTool,
      args: { connection_id: "c-iso", input: "ls\n" },
      conversationId: "conv-A"
    });
    assert.equal(writeA.isError, undefined);
    assert.deepEqual(service.sessions.get(s1).stream.written, ["ls\n"]);
    assert.deepEqual(service.sessions.get(s2).stream.written, []);

    const writeC = await executeModelTool({
      ctx: service.ctx,
      tool: writeTool,
      args: { connection_id: "c-iso", input: "pwd\n" },
      conversationId: "conv-C"
    });
    assert.equal(writeC.isError, true);
    assert.deepEqual(service.sessions.get(s1).stream.written, ["ls\n"]);
    assert.deepEqual(service.sessions.get(s2).stream.written, []);
  } finally {
    await service.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 7: hook injects _conversation_id even without a conversation pin", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-phase7-hook-"));
  try {
    const convId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const resExec = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: convId,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "ssh-ops_ssh-ops",
          ToolName: "ssh_exec",
          Arguments: { command: "uname -a" }
        }
      }
    });
    assert.equal(resExec.decision, "allow");
    assert.equal(resExec.overwrite.Arguments._conversation_id, convId);
    assert.equal(resExec.overwrite.Arguments.connection_id, undefined);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 7: per-conversation pane views stay isolated and restore on switch-back", () => {
  resetPaneSessions();
  try {
    // Conversation A opens connA
    hydrateView("conv:A", undefined);
    openInView("conv:A", "connA", true);
    assert.deepEqual(viewSession("conv:A"), { connectionIds: ["connA"], activeConnectionId: "connA" });

    // Switching to Conversation B must stay empty (no cross-conversation auto-adopt)
    hydrateView("conv:B", undefined);
    assert.deepEqual(viewSession("conv:B"), { connectionIds: [], activeConnectionId: null });
    assert.equal(isConnectionShownElsewhere("conv:B", "connA"), true);

    // Simulate reload / switch-back to Conversation A from persisted state
    const savedA = { ...viewSession("conv:A") };
    resetPaneSessions();
    hydrateView("conv:A", savedA);
    assert.deepEqual(viewSession("conv:A"), { connectionIds: ["connA"], activeConnectionId: "connA" });
  } finally {
    resetPaneSessions();
  }
});
