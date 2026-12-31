import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createDisplaySettings } from "../src/client/terminal-display/settings.js";

test("v0.4.21 ConnectDialog hides filtered selection, quick-connects, and isolates saved vs temporary jump hosts", async (t) => {
  const temp = mkdtempSync(join(process.cwd(), "node_modules", ".ssh-connect-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    actEnv: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.window.localStorage });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    rmSync(temp, { recursive: true, force: true });
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    if (prev.navigator) Object.defineProperty(globalThis, "navigator", prev.navigator);
    else delete globalThis.navigator;
    if (prev.localStorage) Object.defineProperty(globalThis, "localStorage", prev.localStorage);
    else delete globalThis.localStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.actEnv;
  });

  const bundle = join(temp, "dialog.cjs");
  await build({
    entryPoints: ["src/client/panel/ConnectDialog.jsx"],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["react"]
  });
  const { ConnectDialog } = createRequire(import.meta.url)(bundle);
  const { createRoot } = await import("react-dom/client");
  const calls = [];
  const api = {
    profileList: async () => ({
      profiles: ["alpha", "beta"].map((name) => ({ name, profileId: name, host: name, port: 22, username: "tester" }))
    }),
    profileConnect: async (args) => { calls.push(args); throw new Error("deliberate stop before SSH"); }
  };
  await act(async () => {
    root = createRoot(document.getElementById("root"));
    root.render(React.createElement(ConnectDialog, { api, onClose: () => assert.fail("unexpected close") }));
  });
  const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(name));
  const click = (el) => act(async () => el.click());

  await click([...document.querySelectorAll("div")].find((d) => d.textContent === "alpha"));
  assert.ok(button("连接并打开"));

  const search = document.querySelector('input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(search, "beta");
    search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  assert.equal(button("连接并打开"), undefined);

  await click(document.querySelector(".dsh-ssh-ops-connect-quick"));
  assert.deepEqual(calls.map((c) => c.profileId), ["beta"]);

  await click(button("高级连接选项"));
  await click(button("ProxyJump"));
  await click(button("添加跳板"));
  await click(button("临时连接"));
  assert.equal(button("添加跳板")?.parentElement.querySelectorAll("select").length, 0);
  await click(button("已保存的服务器"));
  assert.equal(button("添加跳板").parentElement.querySelectorAll("select").length, 1);
});

test("v0.4.21 SshResources persists expanded groups, shows online counts, and uses ConfirmActionDialog", () => {
  const source = readFileSync(new URL("../src/client/SshResources.jsx", import.meta.url), "utf8");
  assert.match(source, /const \[expandedGroups, setExpandedGroups\] = useState\(loadExpandedGroups\)/);
  assert.match(source, /Array\.isArray\(parsed\)/);
  assert.match(source, /groups\.length === 0 \? renderProfiles\(ungrouped\)/);
  assert.match(source, /if \(query\) return;/);
  assert.match(source, /<GroupChevron expanded=\{!collapsed\}/);
  assert.match(source, /function ConfirmActionDialog/);
  assert.match(source, /全部展开/);
  assert.match(source, /全部收起/);
  assert.doesNotMatch(source, /window\.confirm\(/);
});

test("v0.4.21 display settings default highlighting to on while preserving explicit and legacy opt-outs", () => {
  const KEY = "dsh-ssh-ops.terminal-display.v1";
  const LEGACY_KEY = "dsh-ssh-ops.private-output-highlight.enabled";
  const makeFixture = (initial = {}) => {
    const map = new Map(Object.entries(initial));
    const listeners = new Set();
    const storage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); }
    };
    const eventTarget = {
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn)
    };
    const dispatch = (value, key = KEY) => {
      if (value === null) map.delete(key);
      else map.set(key, value);
      for (const fn of listeners) fn({ key, storageArea: storage });
    };
    return { storage, eventTarget, dispatch };
  };

  assert.deepEqual(createDisplaySettings(makeFixture()).getSnapshot(), { theme: "system", highlightEnabled: true });
  assert.equal(createDisplaySettings(makeFixture({ [LEGACY_KEY]: "false" })).getSnapshot().highlightEnabled, false);
  assert.equal(createDisplaySettings(makeFixture({ [KEY]: JSON.stringify({ theme: "light", highlightEnabled: false }) })).getSnapshot().highlightEnabled, false);

  const f = makeFixture({
    [LEGACY_KEY]: "false",
    [KEY]: JSON.stringify({ theme: "dark", highlightEnabled: false })
  });
  const store = createDisplaySettings(f);
  const stop = store.subscribe(() => {});
  f.dispatch(null);
  assert.deepEqual(store.getSnapshot(), { theme: "system", highlightEnabled: false });
  stop();
});
