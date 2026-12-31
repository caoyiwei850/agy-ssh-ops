import test from "node:test";
import assert from "node:assert/strict";
import { AntigravitySshApi } from "../src/client/mcp-api.js";
import { readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
  const sftpRoot = makeTempDir("agy-phase2-sftp-");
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
    sftpRoot,
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
      rmSync(sftpRoot, { recursive: true, force: true });
    }
  };
}

async function connectMcpClient(dataDir) {
  const cliPath = resolve(import.meta.dirname, "..", "src", "mcp", "cli.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, `--data-dir=${dataDir}`],
    stderr: "pipe"
  });
  const client = new Client({ name: "phase2-test-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

test("Phase 2: database RPCs share grants and hook-scoped bindings with real MCP tools", async t => {
  if (!process.getBuiltinModule?.("node:sqlite")) return t.skip("node:sqlite unavailable");
  const dataDir = makeTempDir("agy-phase2-db-");
  const { client, transport } = await connectMcpClient(dataDir);
  t.after(async () => {
    await client.close();
    await transport.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const api = new AntigravitySshApi({ callServerTool: request => client.callTool(request) }).forDatabase("chat-A");
  const model = (name, args = {}) => client.callTool({ name, arguments: { ...args, _conversation_id: "chat-A" } });
  const config = { name: "probe", type: "sqlite", database: ":memory:", environment: "test" };
  assert.equal((await api.dbTest(config)).probe, "metadata");
  assert.equal((await api.dbListConnections()).connections.length, 0);
  const { dbConnectionId } = await api.dbConnect(config);
  await api.dbBind(dbConnectionId);
  const listed = (await model("db_list_connections")).structuredContent;
  assert.equal(listed.boundId, dbConnectionId);
  assert.equal(listed.connections[0].environment, "test");
  assert.equal(listed.connections[0].currentConversation, true);
  assert.equal(listed.connections[0].readOnly, true);
  const write = { db_connection_id: dbConnectionId, sql: "CREATE TABLE demo (n INTEGER)" };
  assert.equal((await model("db_execute", write)).isError, true);
  await api.dbSetMode(dbConnectionId, false, "once");
  const missingContext = await client.callTool({ name: "db_execute", arguments: write });
  assert.equal(missingContext.isError, true);
  assert.match(missingContext.content[0].text, /Missing conversation ID/);
  assert.equal((await model("db_execute", write)).structuredContent.affectedRows, 0);
  await assert.rejects(api.dbExecute(dbConnectionId, "INSERT INTO demo VALUES (1)"), { code: "db-read-only" });
  await api.dbSetMode(dbConnectionId, false, "disconnect");
  await api.dbExecute(dbConnectionId, "INSERT INTO demo VALUES (1)");
  await assert.rejects(api.dbExecute(dbConnectionId, "DELETE FROM demo"), { code: "db-confirm" });
  assert.equal((await api.dbExecute(dbConnectionId, "DELETE FROM demo", undefined, true)).affectedRows, 1);
  assert.equal((await api.dbQuery(dbConnectionId, "SELECT 1", [], "local")).rowCount, 1);
  assert.equal((await api.dbCancel(dbConnectionId, "local")).cancelled, false);
  await api.dbDisconnect(dbConnectionId);
  const connect = { type: "sqlite", database: ":memory:", via_ssh: "no" };
  assert.equal((await model("db_connect", connect)).isError, true);
  assert.match((await model("db_list_connections")).content[0].text, /disconnected/);
  await api.dbBind(null);
  assert.ok((await model("db_connect", connect)).structuredContent.dbConnectionId);
  const log = await api.dbAudit({ source: "AI", conversationId: "chat-A", format: "json" });
  assert.ok(JSON.parse(log.content).some(e => e.error === "db-bound"));
  assert.ok(log.entries.some(e => e.action === "execute" && e.status === "ok" && e.connection === dbConnectionId));
  assert.equal((await api.dbAudit(10)).days, 10);
});

test("Phase 2: Real MCP stdio server exposes entrypoints, 41 model tools, 6 app-only tools, resources, approval gate, and local SFTP transfer", async t => {
  const sshd = await startTestSshd();
  const dataDir = makeTempDir("agy-phase2-data-");
  const transferDir = makeTempDir("agy-phase2-transfer-");
  const { client, transport } = await connectMcpClient(dataDir);

  try {
    // 1. Tool inventory & metadata verification (v0.2.0: 2 entrypoints + 41 model + 6 app-only)
    const { tools } = await client.listTools();
    assert.equal(tools.length, 49, `Expected 49 total tools (2 entrypoints + 41 model + 6 app-only), got ${tools.length}`);

    const termEntry = tools.find((t) => t.name === "ssh_ops_open_terminal");
    assert.equal(termEntry?._meta?.ui?.resourceUri, "ui://ssh-ops/panel.html");
    assert.equal(termEntry?._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.type, "aux_pane");
    assert.equal(termEntry?._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.hideFloatingComposer, true);

    const wbEntry = tools.find((t) => t.name === "ssh_ops_open_workbench");
    assert.equal(wbEntry?._meta?.ui?.resourceUri, "ui://ssh-ops/workbench.html");
    assert.equal(wbEntry?._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.type, "global");

    const appOnlyTools = tools.filter((t) => Array.isArray(t._meta?.ui?.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === "app");
    assert.equal(appOnlyTools.length, 6);

    // 2. MCP App UI resources (aux_pane right terminal + global left config workbench)
    const { resources } = await client.listResources();
    assert.equal(resources.length, 2);
    const panelRes = await client.readResource({ uri: "ui://ssh-ops/panel.html" });
    assert.equal(panelRes.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(panelRes.contents[0].text.includes("<!doctype html>"));

    // 3. UI prefs persistence via app-only tool
    await client.callTool({
      name: "ssh_ops_ui_prefs",
      arguments: { action: "patch", set: { "ssh.theme": "dark" } }
    });
    const prefsLoaded = await client.callTool({
      name: "ssh_ops_ui_prefs",
      arguments: { action: "load" }
    });
    assert.equal(prefsLoaded.structuredContent.ok, true);
    assert.equal(prefsLoaded.structuredContent.value.entries["ssh.theme"], "dark");

    // 4. Save profile + store 0600 encrypted password + connect via app-only tools
    const saveRes = await client.callTool({
      name: "ssh_ops_ui_rpc",
      arguments: {
        method: "profileSave",
        args: {
          name: "mcp-sshd",
          host: "127.0.0.1",
          port: sshd.port,
          username: "tester",
          authKind: "password",
          groupId: null
        }
      }
    });
    assert.equal(saveRes.structuredContent.ok, true);
    const profileId = saveRes.structuredContent.value.profile.profileId;
    const passRef = saveRes.structuredContent.value.credentialRefs.password;

    const credRes = await client.callTool({
      name: "ssh_ops_ui_credential",
      arguments: { action: "set", ref: passRef, value: "test123" }
    });
    assert.equal(credRes.structuredContent.ok, true);

    const connRes = await client.callTool({
      name: "ssh_ops_ui_rpc",
      arguments: { method: "profileConnect", args: { profileId } }
    });
    assert.equal(connRes.structuredContent.ok, true);
    const connectionId = connRes.structuredContent.value.connectionId;

    // 5. Model-facing tools: ssh_list & safe ssh_exec
    const listRes = await client.callTool({ name: "ssh_list", arguments: {} });
    assert.equal(listRes.isError ?? false, false);
    assert.equal(listRes.structuredContent.connections.length, 1);

    const execOk = await client.callTool({
      name: "ssh_exec",
      arguments: { connection_id: connectionId, command: "echo MCP_PHASE2_OK" }
    });
    assert.equal(execOk.isError ?? false, false);
    assert.match(execOk.content[0].text, /MCP_PHASE2_OK/);

    // 6. Fail-closed dangerous command approval gate (reject + allow-once)
    const waitForPending = async () => {
      for (let i = 0; i < 40; i++) {
        const list = await client.callTool({ name: "ssh_ops_ui_approval", arguments: { action: "list" } });
        const pending = list.structuredContent.value.pending;
        if (pending.length > 0) return pending[0];
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("Timed out waiting for pending approval");
    };

    // 6a. Reject path
    const rejectedCall = client.callTool({
      name: "ssh_exec",
      arguments: { connection_id: connectionId, command: "rm -rf /tmp/nonexistent-agy-test" }
    });
    const pending1 = await waitForPending();
    const entry = await client.callTool({ name: "ssh_ops_open_terminal", arguments: {} });
    assert.equal("pendingApprovals" in entry.structuredContent, false);
    assert.equal(pending1.toolName, "ssh_exec");
    await client.callTool({ name: "ssh_ops_ui_approval", arguments: { action: "reject", id: pending1.id } });
    const rejectedResult = await rejectedCall;
    assert.equal(rejectedResult.isError, true);
    assert.match(rejectedResult.content[0].text, /拒绝|rejected/i);

    // 6b. Allow-once path (zero side-effect command matching disk-format deny-list)
    const allowedCall = client.callTool({
      name: "ssh_exec",
      arguments: { connection_id: connectionId, command: "dd if=/dev/null of=/dev/null" }
    });
    const pending2 = await waitForPending();
    await client.callTool({ name: "ssh_ops_ui_approval", arguments: { action: "allow", id: pending2.id } });
    const allowedResult = await allowedCall;
    assert.equal(allowedResult.isError ?? false, false, `Approved command failed: ${JSON.stringify(allowedResult)}`);

    // Change policy through the UI RPC on an already connected test host.
    const savePolicy = async (execPolicy) => {
      const result = await client.callTool({ name: "ssh_ops_ui_rpc", arguments: {
        method: "agentSettingsSave", args: { execPolicy }
      } });
      assert.equal(result.structuredContent.value.execPolicy, execPolicy);
    };
    await savePolicy("allowAll");
    const released = await client.callTool({
      name: "ssh_exec", arguments: { connection_id: connectionId, command: "dd if=/dev/null of=/dev/null" }
    }, undefined, { timeout: 5000 });
    assert.equal(released.isError ?? false, false);
    await savePolicy("standard");

    // 7. Local-disk SFTP upload & download via app-only tool (SHA-256 verified)
    const srcFile = join(transferDir, "payload.bin");
    const dstFile = join(transferDir, "downloaded.bin");
    const payload = Buffer.alloc(64 * 1024, 0x5a);
    writeFileSync(srcFile, payload);
    const expectedHash = createHash("sha256").update(payload).digest("hex");

    const upRes = await client.callTool({
      name: "ssh_ops_ui_local_transfer",
      arguments: {
        action: "upload",
        connectionId,
        localPath: srcFile,
        remotePath: "/uploaded-phase2.bin",
        overwrite: true
      }
    });
    assert.equal(upRes.structuredContent.ok, true, `upload failed: ${JSON.stringify(upRes.structuredContent)}`);

    const downRes = await client.callTool({
      name: "ssh_ops_ui_local_transfer",
      arguments: {
        action: "download",
        connectionId,
        localPath: dstFile,
        remotePath: "/uploaded-phase2.bin",
        overwrite: true
      }
    });
    assert.equal(downRes.structuredContent.ok, true, `download failed: ${JSON.stringify(downRes.structuredContent)}`);
    assert.equal(downRes.structuredContent.value.sha256, expectedHash);
    assert.equal(readFileSync(dstFile).equals(payload), true);

    await t.test("chunked MCP transfers, lost acknowledgements, cancellation and overwrite", () => checkBrowserTransfers(client, connectionId, sshd.sftpRoot));

    // 8. Entrypoint open tool works with empty `{}`
    const openTerm = await client.callTool({ name: "ssh_ops_open_terminal", arguments: {} });
    assert.equal(openTerm.isError ?? false, false);
    assert.equal(openTerm.structuredContent.surface, "aux_pane");
    assert.equal(openTerm.structuredContent.connections.length, 1);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await sshd.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(transferDir, { recursive: true, force: true });
  }
});

async function checkBrowserTransfers(client, connectionId, root) {
  let drop = true;
  const api = new AntigravitySshApi({ async callServerTool(request) {
    const result = await client.callTool(request);
    if (drop && request.arguments.args.action === "chunk" && result.structuredContent?.ok) {
      drop = false;
      throw new Error("simulate lost chunk acknowledgement");
    }
    return result;
  } });
  const payload = Buffer.alloc(5 * 1024 * 1024 + 17);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const file = new Blob([payload]);
  file.arrayBuffer = () => assert.fail("unexpected whole-file read");
  const progress = [];
  const path = "/large.bin";
  const local = join(root, "large.bin");
  await api.sftpUploadFile(connectionId, path, file, sent => progress.push(sent));
  assert.equal(drop, false);
  assert.equal(progress.at(-1), payload.length);
  assert.ok(progress.length > 20);
  assert.ok(readFileSync(local).equals(payload));
  const blob = await api.sftpDownloadFile(connectionId, path);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(payload));
  const pieces = [];
  let closed = false;
  const sink = { async createWritable() { return {
    write: async bytes => pieces.push(bytes), close: async () => { closed = true; }, abort: async () => {}
  }; } };
  await api.sftpDownloadFile(connectionId, path, sink);
  assert.ok(closed && Buffer.concat(pieces).equals(payload));
  await assert.rejects(api.sftpUploadFile(connectionId, path, new Blob(["conflict"])), { code: "target-exists" });
  const abort = new AbortController();
  await assert.rejects(api.sftpUploadFile(connectionId, path, file, n => {
    if (n) abort.abort();
  }, abort.signal, { overwrite: true }), { name: "AbortError" });
  assert.ok(readFileSync(local).equals(payload));
  assert.ok(!readdirSync(root).some(name => name.startsWith(".agy-upload-")));
  await api.sftpUploadFile(connectionId, path, new Blob([]), null, null, { overwrite: true });
  assert.equal(readFileSync(local).length, 0);
}
