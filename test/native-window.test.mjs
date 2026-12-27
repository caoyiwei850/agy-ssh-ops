import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgySshOpsMcpServer } from "../src/mcp/server.js";
import { serveControl } from "../src/mcp/native-control.js";
import { startWindowServer } from "../src/native/window-server.mjs";

test("standalone local window serves workbench, rejects unauthorized requests, and shares ops.sock", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agy-win-data-"));
  const ipcDir = mkdtempSync(join(tmpdir(), "agy-win-ipc-"));
  const { service, dispose } = await createAgySshOpsMcpServer({ dataDir });
  const closeControl = await serveControl(service, ipcDir, async () => false);
  const win = await startWindowServer({ ipcDir });

  t.after(async () => {
    await win.close();
    await closeControl();
    await dispose();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(ipcDir, { recursive: true, force: true });
  });

  assert.match(win.url, /^http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]{48}$/);

  const baseUrl = `http://127.0.0.1:${win.port}`;
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /standalone\.iife\.js/);

  // Unauthorized requests must fail closed
  const unauth = await fetch(`${baseUrl}/api/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify("list")
  });
  assert.equal(unauth.status, 403);

  const badToken = await fetch(`${baseUrl}/api/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SSH-Ops-Token": "wrong" },
    body: JSON.stringify("list")
  });
  assert.equal(badToken.status, 403);

  // Authorized request proxies directly to shared ops.sock
  const listRes = await fetch(`${baseUrl}/api/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SSH-Ops-Token": win.token },
    body: JSON.stringify("list")
  });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.ok(Array.isArray(listBody.rows));

  const overviewRes = await fetch(`${baseUrl}/api/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SSH-Ops-Token": win.token },
    body: JSON.stringify({ action: "ops", request: { op: "overview" } })
  });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.ok, true);
  assert.equal(overview.value.activeConnections, 0);
});
