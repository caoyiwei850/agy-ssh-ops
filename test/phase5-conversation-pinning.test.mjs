import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
    srv.on("error", reject);
  });
}

async function startTestSshd() {
  const port = await getFreePort();
  const sftpRoot = makeTempDir("agy-phase5-sftp-");
  const scriptPath = resolve(import.meta.dirname, "test-sshd.mjs");
  const child = spawn(process.execPath, [scriptPath, String(port), "--sftp-root", sftpRoot, "--reset-sftp-root"], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("test-sshd startup timed out")), 8000);
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("listening")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`test-sshd exited early (${code}): ${stderr}`));
    });
  });
  return {
    port,
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
      rmSync(sftpRoot, { recursive: true, force: true });
    }
  };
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
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("exit", (code) => {
      if (code !== 0) {
        rejectOut(new Error(`Hook exited with code ${code}: ${stderr}`));
        return;
      }
      try {
        resolveOut(JSON.parse(stdout));
      } catch (err) {
        rejectOut(new Error(`Hook returned invalid JSON: ${stdout}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test("Phase 5: Per-conversation SSH target pinning via hooks.json + MCP Server isolates concurrent conversations", async () => {
  const sshdA = await startTestSshd();
  const sshdB = await startTestSshd();
  const dataDir = makeTempDir("agy-phase5-data-");
  const cliPath = resolve(import.meta.dirname, "..", "src", "mcp", "cli.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, `--data-dir=${dataDir}`],
    stderr: "pipe"
  });
  const client = new Client({ name: "phase5-pin-test", version: "1.0.0" }, { capabilities: {} });

  try {
    await client.connect(transport);

    // Connect two distinct SSH servers (Server A & Server B)
    const connectServer = async (name, port) => {
      const saved = await client.callTool({
        name: "ssh_ops_ui_rpc",
        arguments: {
          method: "profileSave",
          args: { name, host: "127.0.0.1", port, username: "tester", authKind: "password", groupId: null }
        }
      });
      assert.equal(saved.structuredContent.ok, true);
      await client.callTool({
        name: "ssh_ops_ui_credential",
        arguments: { action: "set", ref: saved.structuredContent.value.credentialRefs.password, value: "test123" }
      });
      const conn = await client.callTool({
        name: "ssh_ops_ui_rpc",
        arguments: { method: "profileConnect", args: { profileId: saved.structuredContent.value.profile.profileId } }
      });
      assert.equal(conn.structuredContent.ok, true);
      return conn.structuredContent.value.connectionId;
    };

    const connA = await connectServer("server-A", sshdA.port);
    const connB = await connectServer("server-B", sshdB.port);

    // 1. SessionStart & PreInvocation record two conversations
    const conv1 = "11111111-1111-4111-8111-111111111111";
    const conv2 = "22222222-2222-4222-8222-222222222222";
    assert.deepEqual(await runHook(dataDir, { hookEventName: "SessionStart", conversationId: conv1, lastUserInput: "Check server A nginx" }), {});
    assert.deepEqual(await runHook(dataDir, { hookEventName: "SessionStart", conversationId: conv2, lastUserInput: "Deploy server B worker" }), {});

    // 2. Pin conv1 -> connA, conv2 -> connB via UI RPC
    const pin1 = await client.callTool({
      name: "ssh_ops_ui_rpc",
      arguments: { method: "selectConnection", args: { conversationId: conv1, connectionId: connA } }
    });
    assert.equal(pin1.structuredContent.ok, true);

    const pin2 = await client.callTool({
      name: "ssh_ops_ui_rpc",
      arguments: { method: "selectConnection", args: { conversationId: conv2, connectionId: connB } }
    });
    assert.equal(pin2.structuredContent.ok, true);

    const snapshot = async args => (await client.callTool({
      name: "ssh_ops_ui_rpc", arguments: { method: "list", args }
    })).structuredContent.value;
    const globalList = await snapshot({});
    const combined = await snapshot({ conversationId: conv1, includeSidebarPreference: true });
    assert.equal(combined.pinnedConnectionId, connA);
    assert.equal(combined.globalActiveConnectionId, globalList.activeConnectionId);
    assert.equal(typeof combined.autoRevealSidebar, "boolean");

    // 3. UI conversation list reflects both conversations with their pinnedConnectionId
    const convList = await client.callTool({ name: "ssh_ops_ui_conversations", arguments: {} });
    assert.equal(convList.structuredContent.ok, true);
    assert.equal(convList.structuredContent.value.latestConversationId, conv2);
    const conv1Row = convList.structuredContent.value.conversations.find((c) => c.conversationId === conv1);
    const conv2Row = convList.structuredContent.value.conversations.find((c) => c.conversationId === conv2);
    assert.equal(conv1Row?.pinnedConnectionId, connA);
    assert.equal(conv2Row?.pinnedConnectionId, connB);

    // 4. PreToolUse injects _conversation_id into ssh_ops_open_terminal -> MCP returns conversationId & pinnedConnectionId
    const openHook = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_ops_open_terminal", Arguments: {} }
      }
    });
    assert.equal(openHook.decision, "allow");
    assert.equal(openHook.overwrite.Arguments._conversation_id, conv1);

    const openRes = await client.callTool({
      name: "ssh_ops_open_terminal",
      arguments: openHook.overwrite.Arguments
    });
    assert.equal(openRes.structuredContent.conversationId, conv1);
    assert.equal(openRes.structuredContent.pinnedConnectionId, connA);

    // 5. PreToolUse enforces isolation: conv1 ssh_exec without connection_id -> rewritten to connA
    const execHook1 = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_exec", Arguments: { command: "echo FROM_CONV1" } }
      }
    });
    assert.equal(execHook1.decision, "allow");
    assert.equal(execHook1.overwrite.Arguments.connection_id, connA);
    assert.equal(execHook1.overwrite.Arguments._conversation_id, conv1);

    const execRes1 = await client.callTool({ name: "ssh_exec", arguments: execHook1.overwrite.Arguments });
    assert.equal(execRes1.isError ?? false, false);
    assert.match(execRes1.content[0].text, /FROM_CONV1/);

    // 6. Cross-server attempt from conv1 -> connB is hard-denied by PreToolUse
    const crossDeny = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_exec", Arguments: { connection_id: connB, command: "hostname" } }
      }
    });
    assert.equal(crossDeny.decision, "deny");
    assert.match(crossDeny.reason, /已固定 SSH 目标/);

    // 7. Opening a new connection while pinned is hard-denied by PreToolUse
    const newConnDeny = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_connect_profile", Arguments: { profile: "server-B" } }
      }
    });
    assert.equal(newConnDeny.decision, "deny");

    // 8. Concurrent conv2 routes to connB independently
    const execHook2 = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv2,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_exec", Arguments: { command: "echo FROM_CONV2" } }
      }
    });
    assert.equal(execHook2.decision, "allow");
    assert.equal(execHook2.overwrite.Arguments.connection_id, connB);

    // 9. PreInvocation injects pin notice once (idempotent on repeat), and announces unpin
    const preInv1 = await runHook(dataDir, { hookEventName: "PreInvocation", conversationId: conv1, invocationNum: 0 });
    assert.equal(preInv1.injectSteps?.length, 1);
    assert.match(preInv1.injectSteps[0].systemMessage.systemMessage, new RegExp(connA));

    const preInvRepeat = await runHook(dataDir, { hookEventName: "PreInvocation", conversationId: conv1, invocationNum: 0 });
    assert.deepEqual(preInvRepeat, {});

    // Unpin conv1 -> notice cleared & PreToolUse stops rewriting
    await client.callTool({
      name: "ssh_ops_ui_rpc",
      arguments: { method: "selectConnection", args: { conversationId: conv1, connectionId: null } }
    });
    const preInvUnpin = await runHook(dataDir, { hookEventName: "PreInvocation", conversationId: conv1, invocationNum: 0 });
    assert.equal(preInvUnpin.injectSteps?.length, 1);
    assert.match(preInvUnpin.injectSteps[0].systemMessage.systemMessage, /cleared/i);

    const afterUnpin = await runHook(dataDir, {
      hookEventName: "PreToolUse",
      conversationId: conv1,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "ssh-ops_ssh-ops", ToolName: "ssh_exec", Arguments: { command: "echo FREE" } }
      }
    });
    assert.deepEqual(afterUnpin, {
      decision: "allow",
      overwrite: {
        Arguments: {
          command: "echo FREE",
          _conversation_id: conv1
        }
      }
    });
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await sshdA.stop();
    await sshdB.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
