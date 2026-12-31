import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { createSshOpsService } from "../src/index.js";
import { handleAppOnlyTool } from "../src/mcp/app-tools.js";
import { createAntigravitySshApi } from "../src/client/mcp-api.js";
import { ServerBackedStorage } from "../src/client/server-storage.js";
import { EN_MESSAGES, hasTranslation } from "../src/i18n/core.js";

const client = join(import.meta.dirname, "../src/client");
test("database panel and parent have English translations for every t() literal", () => {
  const missing = new Set();
  const files = ["SshDatabase.jsx", "SshPanel.jsx", ...readdirSync(join(client, "database")).map(f => "database/" + f)];
  for (const file of files) {
    const src = readFileSync(join(client, file), "utf8");
    for (const [, literal] of src.matchAll(/\bt\(("(?:[^"\\]|\\.)*")\)/g)) {
      const key = JSON.parse(literal);
      if (!Object.hasOwn(EN_MESSAGES, key)) missing.add(key);
    }
  }
  // Interpolated messages use the catalog's template matching.
  for (const text of ["历史 (2)", "2 行 · 8ms", "影响 2 行 · 5ms", "表 (1)", "demo — 2 列",
    "已导出 2 行到服务器文件：\n/tmp/report.csv\n\n可在右侧 SSH 面板的 SFTP 中下载。"]) {
    if (!hasTranslation(text)) missing.add(text);
  }
  assert.deepEqual([...missing], []);
});

const { outputFiles } = await build({
  stdin: {
    resolveDir: client, loader: "jsx",
    contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { SshDatabase } from "./SshDatabase.jsx";
      window.root = createRoot(document.getElementById("root"));
      window.renderChat = id => window.root.render(<SshDatabase api={window.api} conversationId={id} />);
    `
  },
  bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' }
});

async function mount(t, setup = async () => {}, storage = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-db-ui-"));
  const service = await createSshOpsService({ dataDir });
  const calls = [], errors = [];
  const console = new VirtualConsole().on("jsdomError", err => errors.push(err.message))
    .on("error", message => errors.push(String(message)));
  const { window } = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", virtualConsole: console });
  const api = window.api = createAntigravitySshApi({
    async callServerTool({ name, arguments: args }) {
      if (name === "ssh_ops_ui_rpc") calls.push(args);
      return handleAppOnlyTool({ service, name, args });
    }
  });
  // Opaque origin, as in an isolated MCP view. Only the host shim provides storage.
  const prefs = new ServerBackedStorage(api);
  if (storage) Object.defineProperty(window, "localStorage", { value: prefs });
  t.after(async () => {
    window.root?.unmount();
    window.close();
    clearTimeout(prefs.timer);
    await service.dispose();
    rmSync(dataDir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function (value) {
    this.returnValue = value;
    this.dispatchEvent(new window.Event("close"));
  };
  const one = selector => window.document.querySelector(selector);
  const all = selector => [...window.document.querySelectorAll(selector)];
  const button = (label, scope = "") => all(scope + " button").find(b => b.textContent === label);
  const wait = async predicate => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Timed out waiting for " + predicate + "\n" + window.document.body.textContent);
  };
  const change = (el, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new window.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };
  await setup(service, api);
  window.eval(outputFiles[0].text);
  window.renderChat("chat-A");
  await wait(() => one('button[title="刷新"]:enabled') && calls.some(c => c.method === "dbListConnections"));
  return { window, service, api, prefs, calls, one, all, button, wait, change };
}

const hasSqlite = await import("node:sqlite").then(() => true, () => false);
test("form probes before saving, shared grants and chat binding reach the MCP service", { skip: !hasSqlite }, async t => {
  const { service, api, calls, one, all, button, wait, change, window } = await mount(t);
  one('button[title="新建连接"]').click();
  await wait(() => one("form"));
  assert.equal(one('form input[type="checkbox"]').checked, true);
  assert.ok(button("测试连接").disabled);
  change(one("form select"), "sqlite");
  await wait(() => one('input[placeholder="/path/to/database.db"]'));
  change(one('input[placeholder="/path/to/database.db"]'), ":memory:");
  change(all("form select").at(-1), "test");
  await wait(() => !button("测试连接").disabled);
  button("测试连接").click();
  await wait(() => one("form [role=status]"));
  assert.match(one("form [role=status]").textContent, /metadata/);
  assert.equal(service.dbOps.dbConnections.size, 0);
  assert.equal((await api.dbProfileList()).profiles.length, 0);
  assert.equal(calls.find(c => c.method === "dbTest").args.conversationId, "chat-A");
  button("连接", "form").click();
  const grant = () => one('select[aria-label="写入授权"]');
  await wait(() => grant() && button("绑定当前对话"));
  const scoped = api.forDatabase("chat-A");
  const [db] = (await scoped.dbListConnections()).connections;
  assert.equal(db.readOnly, true);
  assert.equal(db.environment, "test");
  assert.ok(db.currentConversation);
  assert.deepEqual([...grant().options].map(o => o.value), ["", "once", "5m", "30m", "disconnect"]);
  assert.match(one("#root").textContent, /SQLite 同步查询不可中断/);
  button("绑定当前对话").click();
  await wait(() => button("解除绑定"));
  assert.equal((await scoped.dbListConnections()).boundId, db.dbConnectionId);
  window.renderChat("chat-B");
  await wait(() => button("绑定当前对话") && calls.some(c => c.method === "dbListConnections" && c.args.conversationId === "chat-B"));
  assert.equal((await api.forDatabase("chat-B").dbListConnections()).boundId, undefined);
  window.renderChat("chat-A");
  await wait(() => button("解除绑定"));
  button("解除绑定").click();
  await wait(() => button("绑定当前对话"));
  assert.equal((await scoped.dbListConnections()).boundId, undefined);
  change(grant(), "5m");
  assert.match(one("dialog").textContent, /人工和 AI.*5 分钟/s);
  button("取消", "dialog").click();
  assert.equal(calls.filter(c => c.method === "dbSetMode").length, 0);
  change(grant(), "disconnect");
  button("确认", "dialog").click();
  await wait(() => button("读写 · 切换为只读"));
  assert.equal((await scoped.dbListConnections()).connections[0].readOnly, false);

  const id = db.dbConnectionId;
  await scoped.dbExecute(id, "CREATE TABLE demo (n INTEGER)");
  await scoped.dbExecute(id, "INSERT INTO demo VALUES (1)");
  const editor = one('textarea[aria-label="SQL"]');
  change(editor, "DELETE FROM demo");
  const run = () => button("执行⌘↵").click();
  run();
  await wait(() => one("dialog"));
  assert.match(one("dialog").textContent, /整表数据.*DELETE FROM demo/s);
  button("取消", "dialog").click();
  await wait(() => button("执行⌘↵"));
  assert.equal((await scoped.dbQuery(id, "SELECT * FROM demo")).rowCount, 1);
  run();
  await wait(() => one("dialog"));
  button("确认", "dialog").click();
  await wait(() => one("#root").textContent.includes("影响 1 行"));
  assert.equal((await scoped.dbQuery(id, "SELECT * FROM demo")).rowCount, 0);
  assert.deepEqual(calls.filter(c => c.args.sql === "DELETE FROM demo").map(c => c.args.confirmed), [false, false, true]);
});

// Use the actual MCP schemas, conversation scoping and cancellation registry.
// Only the database driver is simulated, so no network listener is required.
function networkFixture(service) {
  for (const id of ["alpha", "beta"]) {
    service.dbOps.dbConnections.set(id, {
      id, name: id, type: "clickhouse", readOnly: true, environment: "production",
      config: { host: "db.test", port: 8123, database: id, ssl: "disabled" }
    });
  }
  service.dbOps.listTables = async () => ({ ok: true, value: { tables: ["products"] } });
  service.dbOps.query = async ({ sql, signal }) => {
    if (sql === "SELECT slow") return new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "db-query-failed" } }));
    });
    return { ok: true, value: { columns: ["n"], rows: [{ n: 10 }, { n: 2 }], rowCount: 2, truncated: false } };
  };
}

test("SQL tabs, selection, completion, result actions, masked history, favorites and network cancel", async t => {
  const { window, one, all, wait, change, button, prefs, calls, service } = await mount(t, networkFixture);
  const connection = id => all("div").find(el => el.textContent === "生产 · 只读 · " + id);
  await wait(() => connection("alpha"));
  connection("alpha").click();
  await wait(() => button("绑定当前对话") && one("#root").textContent.includes("products"));
  button("绑定当前对话").click();
  await wait(() => button("解除绑定"));
  connection("beta").click();
  await wait(() => button("绑定当前对话"));
  button("绑定当前对话").click();
  await wait(() => service.dbBindings.get("chat-A") === "beta" && !button("绑定当前对话"));
  const editor = one('textarea[aria-label="SQL"]');
  change(editor, "select * from pro");
  await wait(() => button("products"));
  button("products").click();
  await wait(() => editor.value === "select * from products" && !button("products"));
  button("格式化").click();
  await wait(() => editor.value === "SELECT *\nFROM products");
  one('[title="新查询"]').click();
  await wait(() => button("SQL 2"));
  const second = all('textarea[aria-label="SQL"]')[1];
  const query = "SELECT 'private-string'";
  change(second, query + "; DELETE FROM products");
  second.focus();
  second.setSelectionRange(0, query.length);
  second.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  await wait(() => one("tbody td"));
  const reads = calls.filter(c => c.method === "dbQuery");
  assert.deepEqual(reads.map(c => c.args.sql), [query]);
  assert.ok(reads[0].args.requestId);
  assert.equal(calls.some(c => c.method === "dbExecute"), false);
  one("th button").click();
  await wait(() => one("tbody td").textContent === "2");
  change(one('input[placeholder="搜索当前结果"]'), "10");
  await wait(() => all("tbody td").length === 1);
  let copied;
  window.navigator.clipboard = { writeText: async text => { copied = text; } };
  button("复制结果").click();
  assert.equal(copied, "n\n10");
  const key = "dsh-ssh-ops:db-history:clickhouse:db.test:8123:beta:";
  assert.equal(JSON.parse(prefs.getItem(key))[0].masked, true);
  assert.doesNotMatch(prefs.getItem(key), /private-string/);
  all("button").filter(b => b.textContent === "收藏 SQL")[1].click();
  await wait(() => one('input[placeholder="分组"]'));
  change(one('input[placeholder="分组"]'), "reports");
  change(one('input[placeholder="名称"]'), "sample");
  await wait(() => !button("保存原文到本机").disabled);
  button("保存原文到本机").click();
  await wait(() => prefs.getItem(key + ":saved"));
  assert.deepEqual(JSON.parse(prefs.getItem(key + ":saved")), [{ group: "reports", name: "sample", sql: second.value }]);
  await prefs.flush();
  assert.equal(service.uiPrefsLoad().value.entries[key], prefs.getItem(key));
  button("SQL 1").click();
  await wait(() => button("SQL 1").getAttribute("aria-pressed") === "true");
  assert.equal(editor.value, "SELECT *\nFROM products");
  change(one('optgroup[label="reports"]').parentElement, "0");
  await wait(() => editor.value === second.value);
  change(editor, "SELECT slow");
  editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
  await wait(() => button("停止查询"));
  window.renderChat("chat-B");
  await wait(() => button("绑定当前对话") && one('button[title="刷新"]:enabled'));
  button("停止查询").click();
  await wait(() => one("#root").textContent.includes("已停止查询"));
  const cancel = calls.find(c => c.method === "dbCancel").args;
  assert.equal(cancel.requestId, calls.filter(c => c.method === "dbQuery").at(-1).args.requestId);
  assert.equal(cancel.conversationId, "chat-A");
  assert.equal(cancel.dbConnectionId, "beta");
  assert.equal(service.dbQueries.size, 0);
});

test("opaque iframe with unavailable storage can still run and export a query", async t => {
  const { one, all, wait, button } = await mount(t, networkFixture, false);
  const row = () => all("div").find(el => el.textContent === "生产 · 只读 · alpha");
  await wait(row);
  row().click();
  await wait(() => button("执行⌘↵"));
  button("执行⌘↵").click();
  await wait(() => button("导出 JSON"));
  assert.match(one("#root").textContent, /无法保存到浏览器本地存储/);
  button("导出 JSON").click();
  await wait(() => one("textarea[readonly]"));
  assert.deepEqual(JSON.parse(one("textarea[readonly]").value), [{ n: 10 }, { n: 2 }]);
});

test("audit filters by chat, connection, date and source, exports a masked snapshot and confirms retention", async t => {
  const at = new Date().setHours(12, 0, 0, 0);
  const date = new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const { window, one, all, change, wait, button, calls } = await mount(t, async service => {
    const event = { at, conversation: "chat-A", source: "AI", connection: "alpha", environment: "production",
      target: "=demo", sql: "UPDATE ?", action: "execute", transaction: "", duration: 18,
      status: "blocked", rows: null, error: "db-read-only" };
    for (const diff of [{}, { conversation: "chat-B" }, { connection: "beta" }, { at: at - 86400000 },
      { source: "UI", transaction: "tx1", action: "dbTxCommit", status: "ok", error: "" }]) {
      await service.auditStore.add({ ...event, ...diff });
    }
  });
  button("操作日志").click();
  const entries = () => all("section code").length;
  await wait(() => entries() === 5);
  assert.match(one("section").textContent, /已提交/);
  change(one('select[aria-label="全部对话"]'), "chat-A");
  await wait(() => entries() === 4);
  change(one('select[aria-label="全部连接"]'), "alpha");
  await wait(() => entries() === 3);
  change(one('section input[type=date]'), date);
  await wait(() => entries() === 2);
  change(one('select[aria-label="全部来源"]'), "AI");
  await wait(() => entries() === 1);
  assert.match(one("section").textContent, /18 ms.*连接只读或授权已到期/s);
  assert.equal(window.URL.createObjectURL, undefined);
  button("导出 CSV").click();
  const output = () => one("section textarea[readonly]")?.value;
  await wait(() => output()?.includes("'=demo"));
  assert.equal(output().split("\n").length, 2);
  button("导出 JSON").click();
  await wait(() => output()?.startsWith("["));
  const rows = JSON.parse(output());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sql, "UPDATE ?");
  assert.equal(rows[0].connection, "alpha");
  assert.equal(rows[0].conversation, "chat-A");
  assert.equal(rows[0].source, "AI");
  assert.equal(rows[0].target, "=demo");
  const downloads = [];
  window.URL.createObjectURL = blob => { assert.ok(blob.size > 0); return "blob:local"; };
  window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  button("导出 CSV").click();
  button("导出 JSON").click();
  assert.deepEqual(downloads, ["db-audit.csv", "db-audit.json"]);
  change(one("section label select"), "7");
  button("取消", "dialog").click();
  assert.equal(calls.filter(c => c.method === "dbAudit").length, 1);
  change(one("section label select"), "7");
  button("确认", "dialog").click();
  await wait(() => one("section label select").value === "7");
  assert.deepEqual(calls.filter(c => c.method === "dbAudit").map(c => c.args.days), [undefined, 7]);
});
