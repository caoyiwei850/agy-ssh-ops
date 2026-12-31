import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { createAgySshOpsMcpServer } from "../src/mcp/server.js";
import { handleAppOnlyTool } from "../src/mcp/app-tools.js";
import { createAntigravityCredentials, createAntigravitySshApi } from "../src/client/mcp-api.js";
import { installServerBackedStorage } from "../src/client/server-storage.js";
import { getDisplaySettings, setDisplaySettings, refreshDisplaySettings } from "../src/client/terminal-display/settings.js";
import { loadTerminalFontSize, saveTerminalFontSize } from "../src/client/terminal-zoom.js";
import { ApprovalBanner } from "../src/client/ApprovalBanner.js";

const MAX_HTML_BYTES = 10 * 1024 * 1024;

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeApp({ service, approvalGate }) {
  return {
    async callServerTool({ name, arguments: args }) {
      return await handleAppOnlyTool({ name, args, service, approvalGate });
    }
  };
}

test("Phase 3.1: Built single-file HTML bundles and optional native workbench bundle exist within limits", () => {
  const pluginDir = resolve(import.meta.dirname, "..", "dist", "plugin");
  const uiDir = join(pluginDir, "ui");
  for (const filename of ["panel.html", "workbench.html"]) {
    const filePath = join(uiDir, filename);
    const size = statSync(filePath).size;
    assert.ok(size > 50_000, `${filename} looks unexpectedly small (${size} bytes)`);
    assert.ok(size < MAX_HTML_BYTES, `${filename} exceeds 10 MiB limit (${size} bytes)`);

    const html = readFileSync(filePath, "utf8");
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes("--dsw-alias-bg-layer-1"));
    assert.ok(html.includes("--color-background-primary"));
    assert.equal(/<script[^>]+src=/.test(html), false, `${filename} must not load external scripts`);
    assert.equal(/<link[^>]+rel=["']stylesheet["']/.test(html), false, `${filename} must not load external stylesheets`);
  }

  const nativeBundle = join(pluginDir, "native", "workbench.iife.js");
  assert.ok(existsSync(nativeBundle), "native/workbench.iife.js should remain built");
  const code = readFileSync(nativeBundle, "utf8");
  assert.equal(code.includes("v0.2.0-alpha"), false, "native bundle must not contain alpha version string");
});

test("Phase 3.2: AntigravitySshApi, CredentialsShim, and ServerBackedStorage round-trip cleanly across reloads", async () => {
  const dataDir = makeTempDir("agy-phase3-ui-");
  const bundle = await createAgySshOpsMcpServer({ dataDir });
  try {
    const app = makeFakeApp(bundle);
    const api = createAntigravitySshApi(app);
    const creds = createAntigravityCredentials(app);

    assert.equal(await api.streamTerminal("any"), null);
    assert.equal(api.supportsLocalTransfer, true);

    // Profile + encrypted credentials via client shims
    const saved = await api.profileSave({
      name: "ui-test-host",
      host: "10.0.0.5",
      port: 22,
      username: "admin",
      authKind: "password",
      groupId: null
    });
    assert.equal(saved.profile.name, "ui-test-host");
    const credRes = await creds.set(saved.credentialRefs.password, "ui-secret-pass");
    assert.equal(credRes.ok, true);

    const listed = await api.profileList();
    assert.equal(listed.profiles.length, 1);
    assert.equal(listed.profiles[0].credentialConfigured, true);

    // ServerBackedStorage replaces localStorage across isolated iframe reloads
    const storage1 = await installServerBackedStorage(api);
    globalThis.localStorage.setItem("dsh-ssh-ops:font-size", "15");
    globalThis.localStorage.setItem("dsh-ssh-ops:favs", JSON.stringify(["/var/log"]));
    await storage1.flush();

    // Simulate a fresh iframe reload with empty memory
    const storage2 = await installServerBackedStorage(api);
    assert.equal(storage2.getItem("dsh-ssh-ops:font-size"), "15");
    assert.equal(globalThis.localStorage.getItem("dsh-ssh-ops:favs"), JSON.stringify(["/var/log"]));
    globalThis.localStorage.removeItem("dsh-ssh-ops:font-size");
    await storage2.flush();

    const storage3 = await installServerBackedStorage(api);
    assert.equal(storage3.getItem("dsh-ssh-ops:font-size"), null);

    // Persist the opposite of the initial setting so a fresh default cannot
    // accidentally satisfy the reload check. DB preferences share this shim.
    const initialHighlight = getDisplaySettings().highlightEnabled;
    assert.equal(typeof initialHighlight, "boolean");
    setDisplaySettings({ highlightEnabled: !initialHighlight });
    const dbKey = "dsh-ssh-ops:db-history:sqlite::0::memory::";
    const history = [{ sql: "SELECT ?", masked: true, ok: true, at: 42 }];
    const favorites = [{ group: "checks", name: "ping", sql: "SELECT 1" }];
    storage3.setItem(dbKey, JSON.stringify(history));
    storage3.setItem(dbKey + ":saved", JSON.stringify(favorites));
    saveTerminalFontSize(17);
    await storage3.flush();

    Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
    refreshDisplaySettings();
    assert.equal(getDisplaySettings().highlightEnabled, initialHighlight);

    const restored = await installServerBackedStorage(api);
    assert.deepEqual(JSON.parse(restored.getItem(dbKey)), history);
    assert.deepEqual(JSON.parse(restored.getItem(dbKey + ":saved")), favorites);
    assert.equal(getDisplaySettings().highlightEnabled, !initialHighlight);
    assert.equal(loadTerminalFontSize(), 17);
  } finally {
    await bundle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 3.3: ApprovalBanner renders pending dangerous command and resolves operator Allow Once click", async () => {
  const dataDir = makeTempDir("agy-phase3-banner-");
  const bundle = await createAgySshOpsMcpServer({ dataDir });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const app = makeFakeApp(bundle);
    const api = createAntigravitySshApi(app);

    // Trigger a pending approval on the server side
    const approvalPromise = bundle.approvalGate.request({
      toolName: "ssh_exec",
      callId: "call-1",
      reason: "AI requested: rm -rf /tmp/demo"
    });

    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);
    root.render(React.createElement(ApprovalBanner, { api, pollMs: 50 }));

    // Wait for banner to render the pending request
    for (let i = 0; i < 30; i++) {
      if (container.textContent?.includes("rm -rf /tmp/demo")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.match(container.textContent, /rm -rf \/tmp\/demo/);

    // Click the primary "Allow Once" button (last button in the actions bar)
    const buttons = [...container.querySelectorAll("button")];
    assert.equal(buttons.length, 2);
    buttons[1].click();

    const outcome = await approvalPromise;
    assert.equal(outcome, "allowed-once");

    root.unmount();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    dom.window.close();
    await bundle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Workbench policy changes require in-app confirmation and persist through UI RPC", async () => {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import React from "react";
        import {createRoot} from "react-dom/client";
        import {SshResources} from "./src/client/SshResources.jsx";
        window.root = createRoot(document.getElementById("root"));
        window.root.render(React.createElement(SshResources, {api: window.api}));
      `
    },
    bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' }
  });
  const dataDir = makeTempDir("agy-policy-");
  const bundle = await createAgySshOpsMcpServer({ dataDir });
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "https://localhost/" });
  const { window } = dom;
  const all = (selector) => window.document.querySelectorAll(selector);
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Timed out: " + predicate);
  };
  try {
    window.api = createAntigravitySshApi(makeFakeApp(bundle));
    // jsdom lacks HTMLDialogElement.showModal and close.
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function (value) {
      this.returnValue = value;
      this.dispatchEvent(new window.Event("close"));
    };
    window.eval(outputFiles[0].text);
    await waitFor(() => all('[role=tab]').length === 4);
    all('[role=tab]')[2].click();
    await waitFor(() => all('[role=radio]:enabled').length === 3);
    const tiers = all('[role=radio]');
    tiers[1].click();
    all("dialog button")[0].click();
    assert.equal((await window.api.agentSettingsGet()).execPolicy, "standard");
    tiers[1].click();
    all("dialog button")[1].click();
    await waitFor(() => all("textarea").length);
    assert.equal((await window.api.agentSettingsGet()).execPolicy, "custom");
    const input = all("textarea")[0];
    const rule = "dd if=/dev/null of=/dev/null";
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(input, rule);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await waitFor(() => all("textarea + button:enabled").length);
    all("textarea + button")[0].click();
    all("dialog button")[1].click();
    await waitFor(() => all("textarea:enabled + button:disabled").length);
    assert.deepEqual((await window.api.agentSettingsGet()).execPolicyExact, [rule]);
    tiers[0].click();
    await waitFor(() => tiers[0].getAttribute("aria-checked") === "true");
  } finally {
    window.root?.unmount();
    window.close();
    await bundle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function filePane(t) {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {SshFiles} from "./src/client/SshFiles.jsx";
      window.root = createRoot(document.getElementById("root"));
      window.root.render(React.createElement(SshFiles, {api: window.api, connectionId: "test"}));
    ` },
    bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' }
  });
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "outside-only", url: "https://localhost/" });
  const { window } = dom;
  t.after(() => {
    window.root?.unmount();
    window.close();
  });
  const find = async selector => {
    for (let i = 0; i < 100; i++) {
      const el = window.document.querySelector(selector);
      if (el) return el;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Missing " + selector);
  };
  return { window, find, mount: () => window.eval(outputFiles[0].text) };
}

test("file pane shows download progress and cancels the selected task", async t => {
  const { window, find, mount } = await filePane(t);
  let signal;
  const handle = {};
  window.showSaveFilePicker = async () => handle;
  window.api = {
    list: async () => ({ connections: [] }),
    sftpList: async () => ({ entries: [{ name: "large.bin", size: 8388608, isDirectory: false }] }),
    sftpDownloadFile: async (connectionId, path, destination, report, controllerSignal) => {
      assert.equal(destination, handle);
      signal = controllerSignal;
      report(262144, 8388608);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
  };
  mount();
  const row = await find('[title^="large.bin"]');
  row.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
  const progress = await find("section progress");
  assert.equal(progress.value, 262144);
  assert.equal(progress.max, 8388608);
  progress.parentElement.querySelector("button").click();
  assert.equal(signal.aborted, true);
  await find("section [role=status]:not(:has(progress))");
  assert.equal(window.document.querySelector("[role=alert]"), null);
});

test("SecurityError prompts on the host before packing and cancellation starts no task", async t => {
  const { window, find, mount } = await filePane(t);
  const pending = Promise.withResolvers();
  const localPath = "/tmp/chosen.tar.gz";
  const calls = [];
  window.showSaveFilePicker = async () => { throw new window.DOMException("iframe", "SecurityError"); };
  window.api = {
    sftpList: async () => ({ entries: [{ name: "folder", isDirectory: true }] }),
    pickSavePath: async ({ suggestedName }) => {
      calls.push(suggestedName);
      return calls.length === 1 ? { cancelled: true } : { path: localPath };
    },
    localDownload: async args => { calls.push({ ...args }); return pending.promise; },
    sftpDownloadFile: () => calls.push("unexpected browser download")
  };
  mount();
  (await find('[title^="folder"]')).click();
  const download = await find('button[title*=".tar.gz"]');
  download.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["folder.tar.gz"]);
  assert.equal(window.document.querySelector("section [role=status]"), null);
  download.click();
  const running = await find("section [role=status]:has(progress)");
  assert.deepEqual(calls, ["folder.tar.gz", "folder.tar.gz", {
    connectionId: "test", remotePath: "/folder", localPath, overwrite: true
  }]);
  assert.match(running.textContent, /远端打包中/);
  assert.equal(running.querySelector("button"), null);
  pending.resolve({ bytes: 42, localPath });
  const done = await find("section [role=status]:not(:has(progress))");
  assert.ok(done.textContent.includes("已保存至 " + localPath));
  assert.equal(calls.length, 3);
});

test("file pane refuses silent downloads without a picker and reports host download failures", async t => {
  const { window, find, mount } = await filePane(t);
  const calls = [];
  window.api = {
    sftpList: async () => ({ entries: [{ name: "file.txt", isDirectory: false, size: 42 }] }),
    sftpDownloadFile: () => calls.push("unexpected browser download")
  };
  mount();
  const row = await find('[title^="file.txt"]');
  const download = () => row.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
  download();
  assert.match((await find("[role=alert]")).textContent, /保存对话框/);
  assert.deepEqual(calls, []);
  window.api.pickSavePath = async ({ suggestedName }) => ({ path: "/tmp/" + suggestedName });
  window.api.localDownload = async args => { calls.push({ ...args }); throw new Error("disk full"); };
  download();
  assert.match((await find("section [role=status]")).textContent, /失败.*disk full/);
  assert.match((await find("[role=alert]")).textContent, /disk full/);
  assert.deepEqual(calls, [{ connectionId: "test", remotePath: "/file.txt", localPath: "/tmp/file.txt", overwrite: true }]);
});
