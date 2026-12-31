import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSshOpsService } from "../src/index.js";
import { DatabaseMethods } from "../src/service/database.js";
import { DbOpsManager } from "../src/db-ops.js";
import { DbAudit } from "../src/service/db-audit.js";
import { registerDbTools } from "../src/tools/db.js";
import { dbAuditResultSchema, dbListConnectionsResultSchema } from "../src/schemas.js";

// Node 20 has no built-in SQLite. Keep the driver-independent tests active.
const hasSqlite = await import("node:sqlite").then(() => true, error => {
  if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
  return false;
});
const sqliteTest = hasSqlite ? test : test.skip;

function fixture(t) {
  const service = new DatabaseMethods();
  service.dbOps = new DbOpsManager(service);
  const tables = {};
  const domain = { table(name) {
    const table = new Map();
    table.put = table.set;
    tables[name] = table;
    return table;
  } };
  service.auditStore = new DbAudit(domain);
  t.after(async () => { await service.auditStore.stop(); await service.dbOps.closeAll(); });
  const tools = {};
  registerDbTools({ tools: { register(tool) { tools[tool.name] = tool; } } }, service);
  return { service, tools, tables };
}

sqliteTest("SQLite: agent creates a read-only connection, operator toggles it, logs span two chats", async t => {
  const { service, tools, tables } = fixture(t);
  const exec = { agent: { session: { id: "chat-1" } } };
  const { dbConnectionId } = await tools.db_connect.execute({ type: "sqlite", database: ":memory:", via_ssh: "no", readOnly: false }, exec);
  const input = { db_connection_id: dbConnectionId, sql: "CREATE TABLE demo (value TEXT)" };
  await assert.rejects(tools.db_execute.execute(input, exec), /Read-only/);
  const list = async conversationId => dbListConnectionsResultSchema.parse(await service.dbListConnections({ conversationId })).value.connections[0];
  assert.equal((await list("chat-1")).readOnly, true);
  assert.equal((await list("chat-1")).currentConversation, true);
  assert.equal((await list("chat-2")).currentConversation, false);
  const panel = { dbConnectionId, conversationId: "chat-2" };
  assert.ok((await service.dbSetMode({ ...panel, readOnly: false })).ok);
  await tools.db_execute.execute(input, exec);
  assert.ok((await service.dbExecute({ ...panel, sql: "INSERT INTO demo VALUES ('secret123') /* sensitive */" })).ok);
  assert.ok((await service.dbSetMode({ ...panel, readOnly: true })).ok);
  assert.equal((await service.dbExecute({ ...panel, sql: "DROP TABLE demo" })).error.code, "db-read-only");
  const rows = await service.dbQuery({ ...panel, sql: "SELECT * FROM demo" });
  assert.equal(rows.value.rows.length, 1);
  assert.equal((await list("chat-2")).currentConversation, true);
  const log = dbAuditResultSchema.parse(await service.dbAudit({})).value;
  assert.ok(log.entries.some(e => e.source === "AI" && e.status === "blocked" && e.conversation === "chat-1"));
  assert.ok(log.entries.some(e => e.source === "UI" && e.sql.startsWith("INSERT") && e.rows === 1));
  assert.doesNotMatch(JSON.stringify(log), /secret123|sensitive/);
  tables.events.set("expired", { ...log.entries[0], at: Date.now() - 2 * 86400000 });
  await service.dbAudit({ days: 1 });
  assert.equal(tables.events.has("expired"), false);
  assert.equal(tables.settings.get("retention").days, 1);
});

test("read-only Redis, MongoDB and transaction guards apply before dispatch", async t => {
  const { service } = fixture(t);
  const ops = service.dbOps;
  const record = { id: "c", type: "redis", readOnly: true, config: {} };
  ops.dbConnections.set("c", record);
  ops.run = async () => ({ ok: true, value: {} });
  const run = args => service.dbRun({ dbConnectionId: "c", ...args });
  assert.ok((await run({ command: "get" })).ok);
  assert.equal((await run({ command: "SET", operation: "find" })).error.code, "db-read-only");
  record.type = "mongodb";
  assert.ok((await run({ operation: "findOne" })).ok);
  assert.equal((await run({ operation: "deleteOne", command: "GET" })).error.code, "db-read-only");
  record.type = "mysql";
  assert.equal((await service.dbTxBegin({ dbConnectionId: "c" })).error.code, "db-read-only");
  ops.dbTransactions.set("tx", { dbId: "c" });
  assert.equal((await service.dbTxExecute({ txId: "tx", sql: "DELETE FROM demo" })).error.code, "db-read-only");
  assert.equal((await service.dbTxCommit({ txId: "tx" })).error.code, "db-read-only");
  assert.equal((await service.dbSetMode({ dbConnectionId: "c", readOnly: false })).error.code, "db-busy");
  ops.dbTransactions.clear();
  ops.dbConnections.clear();
});

sqliteTest("shared one-shot grants are atomic, expire before dispatch and never cover a transaction", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:", environment: "production" })).value;
  const mode = duration => service.dbSetMode({ dbConnectionId, readOnly: false, duration });
  await mode("once");
  assert.equal((await service.dbTxBegin({ dbConnectionId })).error.code, "db-once-tx");
  assert.equal((await service.dbExecute({ dbConnectionId, sql: "CREATE TABLE a(x); CREATE TABLE b(y)" })).error.code, "db-once-batch");
  const sql = "CREATE TABLE sample (id INTEGER)";
  const [ai, manual] = await Promise.all([
    tools.db_execute.execute({ db_connection_id: dbConnectionId, sql }),
    service.dbExecute({ dbConnectionId, sql })
  ]);
  assert.equal(ai.affectedRows, 0);
  assert.equal(manual.error.code, "db-read-only");
  for (const duration of ["5", "30"]) {
    await mode(duration);
    const info = (await service.dbListConnections({})).value.connections[0];
    assert.equal(info.environment, "production");
    assert.ok(Math.abs(info.expiresAt - Date.now() - Number(duration) * 60000) < 2000);
    service.dbOps.dbConnections.get(dbConnectionId).expiresAt = Date.now() - 1;
    assert.equal((await service.dbExecute({ dbConnectionId, sql })).error.code, "db-read-only");
  }
});

sqliteTest("chat binding blocks wrong targets, new connections and transaction dispatch even after disconnect", async t => {
  const { service, tools } = fixture(t);
  const connect = async () => (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value.dbConnectionId;
  const a = await connect(), b = await connect();
  const exec = { agent: { session: { id: "chat" } } };
  await service.dbBind({ conversationId: "chat", dbConnectionId: a });
  const query = { db_connection_id: b, sql: "SELECT 1" };
  await assert.rejects(tools.db_query.execute(query, exec), /bound/);
  await assert.rejects(tools.db_connect.execute({ type: "sqlite", database: ":memory:", via_ssh: "no" }, exec), /bound/);
  service.dbOps.dbTransactions.set("t", { dbId: b });
  await assert.rejects(tools.db_tx_commit.execute({ tx_id: "t" }, exec), /bound/);
  await assert.rejects(tools.db_tx_rollback.execute({ tx_id: "t" }, exec), /bound/);
  service.dbOps.dbTransactions.clear();
  assert.equal((await tools.db_query.execute(query, { agent: { session: { id: "other" } } })).rowCount, 1);
  assert.equal((await tools.db_list_connections.execute({}, exec)).boundId, a);
  await service.dbDisconnect({ dbConnectionId: a });
  await assert.rejects(tools.db_query.execute(query, exec), /bound/);
  await assert.rejects(tools.db_query.execute(query, { context: { conversationId: "chat" } }), /bound/);
  await assert.rejects(tools.db_query.execute(query, { extra: { _conversation_id: "chat" } }), /bound/);
  await service.dbBind({ conversationId: "chat", dbConnectionId: b });
  assert.equal((await tools.db_query.execute(query, exec)).rowCount, 1);
  await service.dbBind({ conversationId: "chat", dbConnectionId: null });
  assert.equal((await tools.db_list_connections.execute({}, exec)).boundId, undefined);
  assert.equal((await tools.db_query.execute(query, exec)).rowCount, 1);
});

sqliteTest("bulk mutation checks ignore quoted, commented and nested WHERE; AI cannot confirm", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:", readOnly: false })).value;
  const run = (sql, confirmed = false) => service.dbExecute({ dbConnectionId, sql, confirmed });
  assert.ok((await run("CREATE TABLE items (v TEXT)")).ok);
  assert.ok((await run("CREATE TABLE [where] (v TEXT)")).ok);
  assert.ok((await run("INSERT INTO items VALUES ('keep')")).ok);
  for (const sql of ["UPDATE items SET v='WHERE'", "DELETE FROM items /* WHERE */", "DELETE FROM [where]",
    "UPDATE items SET v=(SELECT v FROM items WHERE v='keep')",
    "UPDATE items SET v='x' WHERE v='no'; DELETE FROM items"]) {
    assert.equal((await run(sql)).error.code, "db-confirm");
  }
  const blocked = await tools.db_execute.execute({ db_connection_id: dbConnectionId, sql: "DELETE FROM items", confirmed: true });
  assert.ok(blocked.blocked);
  assert.equal((await run("UPDATE items SET v='changed' WHERE v='keep'")).value.affectedRows, 1);
  assert.equal((await run("DELETE FROM items", true)).value.affectedRows, 1);
});

sqliteTest("isolated SQLite probe inspects metadata without creating files or exposing a live connection", async t => {
  const { service } = fixture(t);
  const input = { name: "test", type: "sqlite", database: ":memory:" };
  const check = await service.dbTest(input);
  assert.equal(check.ok, true, check.error?.message);
  assert.equal(service.dbOps.dbConnections.size, 0);
  const missing = await service.dbTest({ ...input, database: "/tmp/ops-missing-" + crypto.randomUUID() });
  assert.equal(missing.ok, false);
});

test("query abort belongs to one connection, chat and request; cleanup always runs", async t => {
  const { service } = fixture(t);
  service.dbOps.query = ({ signal }) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "db-query-failed" } }));
  });
  const input = { conversationId: "a", dbConnectionId: "database", requestId: "select-123", sql: "SELECT 1" };
  const running = service.dbQuery(input);
  assert.equal((await service.dbCancel({ ...input, conversationId: "b" })).value.cancelled, false);
  assert.equal((await service.dbCancel(input)).value.cancelled, true);
  assert.equal((await running).error.code, "db-cancelled");
  assert.equal(service.dbQueries.size, 0);
});

sqliteTest("one-shot change notification and constant or broad predicates", async t => {
  const { service, tools } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
  const changed = service.dbListConnections({ watchOnce: [dbConnectionId] });
  for (const predicate of ["1=1", "TRUE", "/*all*/ 2>1", "id=id", "id=1 OR 1=1", "id IN (1,2)", "id BETWEEN 0 AND 999", "id != 0", "id > 0", "id IS NOT NULL"]) {
    assert.equal((await service.dbExecute({ dbConnectionId, sql: "DELETE FROM x WHERE " + predicate })).error.code, "db-confirm");
  }
  await tools.db_execute.execute({ db_connection_id: dbConnectionId, sql: "CREATE TABLE x(id INTEGER)" });
  assert.equal((await changed).value.connections[0].readOnly, true);
});

sqliteTest("expired transaction cannot commit and automatically rolls back once", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  const ops = service.dbOps;
  const calls = [];
  const txId = "tx-expired";
  ops.dbTransactions.set(txId, { dbId: dbConnectionId, txId, handle: { kind: "mysql", conn: {
    async query(sql) { calls.push(sql); }, release() {}
  } } });
  Object.assign(ops.dbConnections.get(dbConnectionId), { readOnly: false, expiresAt: Date.now() - 1 });
  assert.equal((await service.dbTxCommit({ txId })).error.code, "db-read-only");
  const info = (await service.dbListConnections({})).value.connections[0];
  assert.ok(info.readOnly);
  assert.equal(info.transactions, undefined);
  assert.equal(ops.dbTransactions.has(txId), false);
  assert.deepEqual(calls, ["ROLLBACK"]);
});

sqliteTest("watch cleanup on cancellation, replacement, disconnect and transport loss", async t => {
  const { service } = fixture(t);
  for (const cause of ["abort", "empty", "disconnect", "loss"]) {
    const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
    await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
    const record = service.dbOps.getRecord(dbConnectionId);
    const controller = new AbortController();
    const pending = service.dbListConnections({ watchId: cause, watchOnce: [dbConnectionId], signal: controller.signal });
    assert.equal(record.grantWatchers.size, 1);
    if (cause === "abort") controller.abort();
    if (cause === "empty") await service.dbListConnections({ watchId: cause, watchOnce: [] });
    if (cause === "disconnect") await service.dbDisconnect({ dbConnectionId });
    if (cause === "loss") {
      service.dbOps.handleDbTransportLoss(dbConnectionId, record.client, new Error("test"));
      record.client.close();
    }
    assert.equal(record.grantWatchers.size, 0);
    assert.equal(service.dbWatches.size, 0);
    await pending;
  }
});

sqliteTest("SQLite enforces query_only between writes and restores it after errors", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  const db = service.dbOps.getRecord(dbConnectionId).client;
  const direct = () => db.exec("CREATE TABLE unexpected (x)");
  assert.throws(direct, /readonly/);
  for (const sql of ["CREATE TABLE sample (n)", "INSERT INTO missing VALUES (1)"]) {
    await service.dbSetMode({ dbConnectionId, readOnly: false, duration: "once" });
    const result = await service.dbExecute({ dbConnectionId, sql });
    assert.equal(result.ok, sql.startsWith("CREATE"));
    assert.throws(direct, /readonly/);
    assert.equal((await service.dbListConnections({})).value.connections[0].readOnly, true);
  }
});

sqliteTest("temporary SSH history identity survives reconnect; concurrent chats can reuse a query ID", async t => {
  const { service } = fixture(t);
  const { dbConnectionId } = (await service.dbConnect({ type: "sqlite", database: ":memory:" })).value;
  service.connections = new Map();
  const identity = async (id, host) => {
    service.connections.set(id, { host, port: 22, username: "reader" });
    const { dbConnectionId: temporary } = (await service.dbConnect({ type: "sqlite", database: ":memory:", sshConnectionId: id })).value;
    const item = (await service.dbListConnections({})).value.connections.find(c => c.dbConnectionId === temporary);
    await service.dbDisconnect({ dbConnectionId: temporary });
    return item.sshStorageId;
  };
  const key = await identity("one", "host-a");
  assert.ok(key);
  assert.equal(key, await identity("two", "host-a"));
  assert.notEqual(key, await identity("three", "host-b"));
  const sqlite = service.dbQuery({ dbConnectionId, sql: "SELECT 1", requestId: "local" });
  assert.equal((await service.dbCancel({ dbConnectionId, requestId: "local" })).value.cancelled, false);
  assert.equal((await sqlite).value.rowCount, 1);
  service.dbOps.dbConnections.set("net", { id: "net", type: "clickhouse", config: { host: "localhost", port: 8123 } });
  service.dbOps.fetchImpl = (_, { signal }) => new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason)));
  const input = { dbConnectionId: "net", requestId: "same", sql: "SELECT 1" };
  const a = service.dbQuery(input);
  const b = service.dbQuery({ ...input, conversationId: "other" });
  assert.equal(service.dbQueries.size, 2);
  await service.dbCancel(input);
  assert.equal((await a).error.code, "db-cancelled");
  assert.equal(service.dbQueries.size, 1);
  await service.dbCancel({ ...input, conversationId: "other" });
  assert.equal((await b).error.code, "db-cancelled");
});

test("timed grants roll back live transactions without waiting for another RPC", async t => {
  const { service, tools } = fixture(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const ops = service.dbOps;
  const calls = [];
  const record = { id: "net", type: "mysql", config: {}, readOnly: true, client: { async end() {} } };
  ops.dbConnections.set("net", record);
  ops.mysqlCheckout = async () => ({
    async query(sql) { calls.push(sql); return [{ affectedRows: 1 }]; },
    release() { calls.push("released"); }
  });
  const exec = { extra: { conversationId: "chat-A" } };
  await service.dbSetMode({ dbConnectionId: "net", readOnly: false, duration: "5m" });
  const { txId } = await tools.db_tx_begin.execute({ db_connection_id: "net" }, exec);
  assert.deepEqual((await service.dbListConnections({})).value.connections[0].transactions, [txId]);
  t.mock.timers.tick(60000);
  await tools.db_tx_execute.execute({ tx_id: txId, sql: "UPDATE demo SET v = 1 WHERE id = 9" }, exec);
  t.mock.timers.tick(240000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.readOnly, true);
  assert.equal(ops.dbTransactions.size, 0);
  assert.deepEqual(calls, ["START TRANSACTION", "UPDATE demo SET v = 1 WHERE id = 9", "ROLLBACK", "released"]);
  const { entries } = (await service.dbAudit({ conversationId: "chat-A", source: "AI" })).value;
  assert.ok(entries.some(e => e.transaction === txId && e.action === "dbTxRollback" && e.automatic && e.status === "ok"));
  await service.dbSetMode({ dbConnectionId: "net", readOnly: false, duration: "30m" });
  await service.dbSetMode({ dbConnectionId: "net", readOnly: false, duration: "disconnect" });
  t.mock.timers.tick(1800001);
  assert.equal(record.readOnly, false);
  assert.equal(record.expiresAt, undefined);
});

sqliteTest("native storage preserves legacy write access and masked audit across restarts", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-db-"));
  let service = await createSshOpsService({ dataDir });
  t.after(async () => { await service.dispose(); rmSync(dataDir, { recursive: true, force: true }); });
  const input = { name: "legacy", type: "sqlite", database: ":memory:", environment: "test" };
  const { profile } = (await service.dbProfileSave(input)).value;
  const { dbProfileId } = profile;
  assert.equal(profile.readOnly, true);
  const legacy = service.dbProfileTable.get(dbProfileId);
  delete legacy.readOnly;
  await service.dbProfileTable.put(dbProfileId, legacy);
  const secret = "sensitive-password";
  const other = (await service.dbProfileSave({ name: "remote", type: "mysql", host: "original", password: secret })).value.profile;
  const probe = await service.dbTest({ dbProfileId: other.dbProfileId, type: "mysql", host: "changed", name: "remote" });
  assert.equal(probe.error.code, "db-password");
  await service.dispose();
  service = await createSshOpsService({ dataDir });
  const saved = (await service.dbProfileSave({ ...input, dbProfileId, name: "edited" })).value.profile;
  assert.equal(saved.readOnly, false);
  const { dbConnectionId } = (await service.dbProfileConnect({ dbProfileId, conversationId: "chat-B" })).value;
  const info = (await service.dbListConnections({})).value.connections[0];
  assert.equal(info.readOnly, false);
  assert.equal(info.environment, "test");
  const sql = "CREATE TABLE hidden_table (hidden_col TEXT)";
  assert.ok((await service.dbExecute({ dbConnectionId, sql })).ok);
  assert.ok((await service.dbExecute({ dbConnectionId, sql: "INSERT INTO hidden_table VALUES (?)", params: [secret] })).ok);
  await service.dbAudit({ days: 7 });
  await service.dispose();
  service = await createSshOpsService({ dataDir });
  const log = (await service.dbAudit()).value;
  assert.equal(log.days, 7);
  assert.ok(log.entries.some(e => e.connection === dbConnectionId && e.sql.startsWith("INSERT")));
  assert.doesNotMatch(readFileSync(join(dataDir, "storage", "db_ops_audit.json"), "utf8"), /sensitive-password|hidden_table|hidden_col/);
});

test("audit retention, four filters and masked CSV/JSON export", async t => {
  const { service, tables } = fixture(t);
  const at = new Date().setHours(12, 0, 0, 0);
  const date = new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const event = { source: "UI", action: "query", sql: "SELECT ?", transaction: "", status: "ok",
    connection: "db", conversation: "chat", target: "test", at, duration: 8, rows: 1, error: "" };
  for (let i = 0; i < 1001; i++) tables.events.set(String(i), { ...event, at: at - 10000 + i });
  tables.events.set("expired", { ...event, at: Date.now() - 31 * 86400000 });
  const initial = (await service.dbAudit()).value;
  assert.equal(initial.days, 30);
  assert.equal(initial.entries.length, 1000);
  assert.equal(tables.events.has("expired"), false);
  assert.equal(tables.events.has("0"), false);
  for (const diff of [{ conversation: "other" }, { at: at - 86400000 }, { connection: "other" }, {}]) {
    tables.events.set(crypto.randomUUID(), { ...event, source: "AI", target: '=formula,"demo"', ...diff });
  }
  const filter = { conversationId: "chat", dbConnectionId: "db", source: "AI", date };
  const csv = dbAuditResultSchema.parse(await service.dbAudit({ ...filter, format: "csv" })).value;
  assert.equal(csv.entries.length, 1);
  assert.match(csv.content, /"'=formula,""demo"""/);
  const json = (await service.dbAudit({ ...filter, format: "json" })).value;
  const rows = JSON.parse(json.content);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].duration, 8);
  assert.equal(rows[0].target, '=formula,"demo"');
});

test("PreToolUse injects the active conversation into database reads, writes and connection lists", async t => {
  const { execFileSync } = await import("node:child_process");
  const dataDir = mkdtempSync(join(tmpdir(), "agy-db-hook-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  for (const tool of ["db_query", "db_execute", "db_list_connections"]) {
    const args = tool === "db_list_connections" ? {} : { db_connection_id: "demo", sql: tool === "db_query" ? "SELECT 1" : "INSERT INTO demo VALUES (1)" };
    const input = JSON.stringify({
      hookEventName: "PreToolUse", conversationId: "active-chat",
      toolCall: { name: "call_mcp_tool", args: {
        ServerName: "ssh-ops_ssh-ops", ToolName: tool, Arguments: { ...args, _conversation_id: "stale" }
      } }
    });
    const result = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "../hooks/ssh-ops-hook.mjs")], {
      env: { ...process.env, PLUGIN_DATA: dataDir }, input, encoding: "utf8"
    }));
    assert.equal(result.decision, "allow", tool);
    assert.deepEqual(result.overwrite.Arguments, { ...args, _conversation_id: "active-chat" }, tool);
  }
});
