import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import {
  App,
  LATEST_PROTOCOL_VERSION,
  applyDocumentTheme,
  applyHostStyleVariables
} from "../src/client/mcp-app-bridge.js";

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  return Promise.resolve()
    .then(() => fn(dom))
    .finally(() => {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      dom.window.close();
    });
}

function dispatchHostMessage(dom, data, source) {
  const event = new dom.window.MessageEvent("message", { data, source });
  dom.window.dispatchEvent(event);
}

test("mcp-app-bridge completes ui/initialize handshake, tool calls, notifications, ping, and source filtering", async () => {
  await withDom(async (dom) => {
    const sent = [];
    const fakeHost = {
      postMessage(msg) {
        sent.push(msg);
        if (msg.method === "ui/initialize") {
          queueMicrotask(() => {
            dispatchHostMessage(dom, {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                hostInfo: { name: "Antigravity", version: "2.0" },
                hostCapabilities: { serverTools: { listChanged: true } },
                hostContext: { theme: "dark", locale: "zh-CN" }
              }
            }, fakeHost);
          });
        } else if (msg.method === "tools/call") {
          queueMicrotask(() => {
            if (msg.params?.name === "fail_tool") {
              dispatchHostMessage(dom, {
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32001, message: "tool failed" }
              }, fakeHost);
            } else {
              dispatchHostMessage(dom, {
                jsonrpc: "2.0",
                id: msg.id,
                result: { structuredContent: { ok: true, echoed: msg.params } }
              }, fakeHost);
            }
          });
        }
      }
    };

    const app = new App({ name: "SSH Terminal", version: "0.2.3" }, {}, { autoResize: false });
    const receivedResults = [];
    const receivedContextUpdates = [];
    app.ontoolresult = (params) => receivedResults.push(params);
    app.onhostcontextchanged = (params) => receivedContextUpdates.push(params);

    await app.connect(fakeHost, fakeHost);

    // 1. Handshake messages and host metadata
    assert.equal(sent[0].method, "ui/initialize");
    assert.equal(sent[0].params.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.equal(sent[1].method, "ui/notifications/initialized");
    assert.deepEqual(app.getHostCapabilities(), { serverTools: { listChanged: true } });
    assert.deepEqual(app.getHostVersion(), { name: "Antigravity", version: "2.0" });
    assert.deepEqual(app.getHostContext(), { theme: "dark", locale: "zh-CN" });

    // 2. callServerTool success & error
    const okRes = await app.callServerTool({ name: "ssh_ops_ui_rpc", arguments: { method: "list", args: {} } });
    assert.equal(okRes.structuredContent.ok, true);
    assert.equal(okRes.structuredContent.echoed.name, "ssh_ops_ui_rpc");

    await assert.rejects(
      () => app.callServerTool({ name: "fail_tool", arguments: {} }),
      (err) => err.message === "tool failed" && err.code === -32001
    );

    // 3. Notifications + hostContext merging + ignoring foreign event.source
    dispatchHostMessage(dom, {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { ignored: true } }
    }, {}); // wrong source
    assert.equal(receivedResults.length, 0);

    dispatchHostMessage(dom, {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { surface: "aux_pane" } }
    }, fakeHost);
    assert.deepEqual(receivedResults, [{ structuredContent: { surface: "aux_pane" } }]);

    dispatchHostMessage(dom, {
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light" }
    }, fakeHost);
    assert.deepEqual(receivedContextUpdates, [{ theme: "light" }]);
    assert.deepEqual(app.getHostContext(), { theme: "light", locale: "zh-CN" });

    // 4. Host ping and teardown requests
    dispatchHostMessage(dom, { jsonrpc: "2.0", id: 99, method: "ping", params: {} }, fakeHost);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent.find((m) => m.id === 99), { jsonrpc: "2.0", id: 99, result: {} });

    let tornDown = false;
    app.onteardown = async () => { tornDown = true; return {}; };
    dispatchHostMessage(dom, { jsonrpc: "2.0", id: 100, method: "ui/resource-teardown", params: {} }, fakeHost);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(tornDown, true);
    assert.deepEqual(sent.find((m) => m.id === 100), { jsonrpc: "2.0", id: 100, result: {} });

    // 5. DOM theme & CSS variable helpers
    applyDocumentTheme("dark");
    assert.equal(dom.window.document.documentElement.getAttribute("data-theme"), "dark");
    assert.equal(dom.window.document.documentElement.style.colorScheme, "dark");

    applyHostStyleVariables({ "--color-text-primary": "#fff", "--ignored": undefined });
    assert.equal(dom.window.document.documentElement.style.getPropertyValue("--color-text-primary"), "#fff");

    app.close();
  });
});

test("mcp-app-bridge enforces custom timeout and rejects pending calls on close", async () => {
  await withDom(async (dom) => {
    const fakeHost = {
      postMessage(msg) {
        if (msg.method === "ui/initialize") {
          queueMicrotask(() => {
            dispatchHostMessage(dom, {
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: LATEST_PROTOCOL_VERSION, hostCapabilities: {}, hostContext: {} }
            }, fakeHost);
          });
        }
      }
    };

    const app = new App({ name: "SSH Ops", version: "0.2.3" }, {}, { autoResize: false });
    await app.connect(fakeHost, fakeHost);

    await assert.rejects(
      () => app.callServerTool({ name: "slow_tool", arguments: {} }, { timeout: 30 }),
      /timed out after 30ms/
    );

    const pending = app.callServerTool({ name: "never_returns", arguments: {} }, { timeout: 5000 });
    app.close();
    await assert.rejects(() => pending, /MCP App connection closed/);
  });
});

test("built UI bundles do not bundle zod or @modelcontextprotocol/ext-apps", () => {
  for (const file of ["dist/plugin/ui/panel.html", "dist/plugin/ui/workbench.html"]) {
    const html = readFileSync(resolve(process.cwd(), file), "utf8");
    assert.doesNotMatch(html, /\[ext-apps\]/);
    assert.doesNotMatch(html, /ZodError/);
  }
});
