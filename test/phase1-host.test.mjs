import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { z } from "zod";
import { FileStorageDomainManager, defineDomain, domainTable } from "../src/host/storage-domain.js";
import { EncryptedCredentialsStore, credentialRef } from "../src/host/credentials-store.js";
import { createSshOpsService } from "../src/index.js";
import { DESCRIPTORS } from "../src/descriptors.js";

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
  const sftpRoot = makeTempDir("agy-sshd-sftp-");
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

test("Phase 1.1: FileStorageDomainManager persists atomically with 0600 permissions and Zod validation", async () => {
  const dataDir = makeTempDir("agy-phase1-storage-");
  try {
    const spec = defineDomain({
      name: "demo_domain",
      version: 1,
      tables: {
        items: domainTable(z.object({ label: z.string().min(1), count: z.number().int() }))
      }
    });

    const mgr1 = new FileStorageDomainManager({ dataDir });
    const dom1 = await mgr1.open(spec);
    const tbl1 = dom1.table("items");
    await tbl1.put("a", { label: "alpha", count: 42 });
    await assert.rejects(() => tbl1.put("bad", { label: "", count: 1.5 }));
    await mgr1.closeAll();

    const filePath = join(dataDir, "storage", "demo_domain.json");
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    const mgr2 = new FileStorageDomainManager({ dataDir });
    const dom2 = await mgr2.open(spec);
    assert.deepEqual(dom2.table("items").get("a"), { label: "alpha", count: 42 });
    await dom2.table("items").delete("a");
    assert.equal(dom2.table("items").get("a"), undefined);
    await mgr2.closeAll();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 1.2: EncryptedCredentialsStore encrypts with AES-256-GCM and enforces 0600 permissions", async () => {
  const dataDir = makeTempDir("agy-phase1-creds-");
  try {
    const store1 = new EncryptedCredentialsStore({ dataDir });
    const ref = credentialRef("AGY_TEST_SECRET_PASSWORD");
    const secretValue = "SuperSecret!Pass#2026";

    assert.equal((await store1.describe(ref)).configured, false);
    assert.equal((await store1.resolve(ref)).value, undefined);

    const setRes = await store1.set(ref, secretValue);
    assert.equal(setRes.ok, true);
    assert.equal((await store1.describe(ref)).configured, true);
    assert.equal((await store1.resolve(ref)).value, secretValue);

    const keyMode = statSync(join(dataDir, ".master.key")).mode & 0o777;
    const vaultPath = join(dataDir, "credentials.enc.json");
    const vaultMode = statSync(vaultPath).mode & 0o777;
    assert.equal(keyMode, 0o600);
    assert.equal(vaultMode, 0o600);

    const rawVault = readFileSync(vaultPath, "utf8");
    assert.equal(rawVault.includes(secretValue), false, "plaintext secret must never appear on disk");

    // Reload from disk in a fresh store instance
    const store2 = new EncryptedCredentialsStore({ dataDir });
    assert.equal((await store2.resolve(ref)).value, secretValue);
    await store2.unset(ref);
    assert.equal((await store2.describe(ref)).configured, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 1.3: SshOpsService boots cleanly, registers all 41 tools, and round-trips encrypted backups + UI prefs", async () => {
  const dataDir = makeTempDir("agy-phase1-service-");
  const service = await createSshOpsService({ dataDir });
  try {
    const toolNames = service.ctx.tools.names();
    assert.equal(toolNames.length, 41, `Expected 41 registered tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
    assert.ok(toolNames.includes("ssh_exec"));
    assert.ok(toolNames.includes("sftp_upload_file"));
    assert.ok(toolNames.includes("db_query"));
    for (const method of ["dbTest", "dbBind", "dbAudit", "dbSetMode", "dbCancel"]) {
      const descriptor = DESCRIPTORS.find(d => d.method === method);
      assert.ok(descriptor?.parameters[0].codec.schema && descriptor.result.schema, method);
      assert.equal(typeof service[method], "function");
      assert.ok(!toolNames.includes(method.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase())));
    }
    assert.ok(toolNames.includes("tunnel_start"));
    assert.ok(toolNames.includes("ssh_session_log_list"));
    assert.ok(toolNames.includes("ssh_batch"));

    // UI prefs persistence
    const patchRes = await service.uiPrefsPatch({ set: { "terminal.fontSize": "14" } });
    assert.equal(patchRes.ok, true);
    assert.equal(service.uiPrefsLoad().value.entries["terminal.fontSize"], "14");

    // Resource + credential + backup round-trip
    const saved = await service.profileSave({
      name: "prod-web-01",
      host: "127.0.0.1",
      port: 2222,
      username: "ops",
      authKind: "password",
      groupId: null
    });
    assert.equal(saved.ok, true);
    await service.ctx.credentials.set(credentialRef(saved.value.credentialRefs.password), "backup-pass-99");

    const exported = await service.resourceBackupExport({ password: "ArchivePass#2026" });
    assert.equal(exported.ok, true, `backup export failed: ${JSON.stringify(exported)}`);

    // Import into a brand new dataDir
    const dataDir2 = makeTempDir("agy-phase1-restore-");
    const service2 = await createSshOpsService({ dataDir: dataDir2 });
    try {
      const preview = await service2.resourceBackupPreview({ password: "ArchivePass#2026", archive: exported.value.archive });
      assert.equal(preview.ok, true, `backup preview failed: ${JSON.stringify(preview)}`);
      assert.equal(preview.value.profiles, 1);

      const imported = await service2.resourceBackupImport({ password: "ArchivePass#2026", archive: exported.value.archive });
      assert.equal(imported.ok, true);
      const list = await service2.profileList();
      assert.equal(list.ok, true);
      assert.equal(list.value.profiles.length, 1);
      assert.equal(list.value.profiles[0].name, "prod-web-01");
      assert.equal(list.value.profiles[0].credentialConfigured, true);
    } finally {
      await service2.dispose();
      rmSync(dataDir2, { recursive: true, force: true });
    }
  } finally {
    await service.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phase 1.4: Real SSH + SFTP + PTY terminal flow against local test-sshd", async t => {
  const sshd = await startTestSshd();
  const dataDir = makeTempDir("agy-phase1-sshd-");
  const service = await createSshOpsService({ dataDir });
  try {
    const saved = await service.profileSave({
      name: "local-test-sshd",
      host: "127.0.0.1",
      port: sshd.port,
      username: "tester",
      authKind: "password",
      groupId: null
    });
    assert.equal(saved.ok, true);
    await service.ctx.credentials.set(credentialRef(saved.value.credentialRefs.password), "test123");

    const connRes = await service.profileConnect({ profileId: saved.value.profile.profileId });
    assert.equal(connRes.ok, true, `profileConnect failed: ${JSON.stringify(connRes)}`);
    const connectionId = connRes.value.connectionId;

    // Exec command
    const execRes = await service.executeCommand({ connectionId, command: "echo PHASE1_OK" });
    assert.equal(execRes.ok, true, `exec failed: ${JSON.stringify(execRes)}`);
    assert.match(execRes.value.stdout, /PHASE1_OK/);

    // SFTP list + read + write
    const listRes = await service.sftpList({ connectionId, path: "/" });
    assert.equal(listRes.ok, true, `sftpList failed: ${JSON.stringify(listRes)}`);
    assert.ok(listRes.value.entries.some((e) => e.name === "welcome.txt"));

    const readRes = await service.sftpReadFile({ connectionId, path: "/welcome.txt" });
    assert.equal(readRes.ok, true, `sftpReadFile failed: ${JSON.stringify(readRes)}`);
    assert.equal(Buffer.from(readRes.value.data, "base64").toString("utf8"), "hello from test-sshd\n");

    const writeRes = await service.sftpWriteFile({
      connectionId,
      path: "/phase1.txt",
      data: Buffer.from("written-by-agy-ssh-ops").toString("base64")
    });
    assert.equal(writeRes.ok, true, `sftpWriteFile failed: ${JSON.stringify(writeRes)}`);
    const conflict = await service.sftpWriteFile({ connectionId, path: "/phase1.txt", data: "eA==", overwrite: false });
    assert.equal(conflict.error?.code, "target-exists", JSON.stringify(conflict));
    const readBack = await service.sftpReadFile({ connectionId, path: "/phase1.txt" });
    assert.equal(Buffer.from(readBack.value.data, "base64").toString("utf8"), "written-by-agy-ssh-ops");

    const data = Buffer.alloc(128 * 1024, 65);
    const create = await service.sftpWriteFile({ connectionId, path: "/bounded.txt", data: data.toString("base64"), overwrite: false });
    assert.equal(create.ok, true);
    const reads = t.mock.method(service.connections.get(connectionId).sftp, "read");
    const bounded = await service.sftpReadFile({ connectionId, path: "/bounded.txt", maxBytes: 1024 });
    assert.equal(bounded.value.truncated, true);
    assert.equal(reads.mock.calls.reduce((total, call) => total + call.arguments[3], 0), 1025);
    assert.equal(bounded.value.bytes, data.length);
    assert.equal(bounded.value.data, data.subarray(0, 1024).toString("base64"));
    const exact = await service.sftpReadFile({ connectionId, path: "/bounded.txt", maxBytes: data.length });
    assert.equal(exact.value.truncated, false);

    // Interactive PTY session + buffered cursor read
    const sessRes = await service.openSession({ connectionId, cols: 80, rows: 24 });
    assert.equal(sessRes.ok, true);
    const sessionId = sessRes.value.sessionId;
    await service.write({ sessionId, data: Buffer.from("echo PTY_HELLO_123\n").toString("base64") });
    let combined = "";
    let cursor;
    for (let i = 0; i < 10; i++) {
      const chunk = await service.read({ sessionId, timeoutMs: 300, after: cursor });
      assert.equal(chunk.ok, true);
      cursor = chunk.value.offset;
      if (chunk.value.data) {
        combined += Buffer.from(chunk.value.data, "base64").toString("utf8");
      }
      if (combined.includes("PTY_HELLO_123")) break;
    }
    assert.match(combined, /PTY_HELLO_123/);

    await t.test("directory methods round-trip nested files after module split", async () => {
      const localPath = join(dataDir, "upload");
      mkdirSync(join(localPath, "nested"), { recursive: true });
      writeFileSync(join(localPath, "nested", "sample"), "directory transfer");
      const remotePath = "/folder";
      const up = await service.sftpUploadDir({ connectionId, localPath, remotePath });
      assert.equal(up.value?.files, 1, JSON.stringify(up));
      const dst = join(dataDir, "download");
      const down = await service.sftpDownloadDir({ connectionId, remotePath, localPath: dst });
      assert.equal(down.value?.files, 1, JSON.stringify(down));
      assert.equal(readFileSync(join(dst, "nested", "sample"), "utf8"), "directory transfer");
    });

    await t.test("failed verification and disconnect clean pending browser uploads", async () => {
      const start = () => service.browserTransfers.request({ action: "upload", connectionId, path: "/sample", size: 0, overwrite: false });
      const first = await start();
      const failed = await service.browserTransfers.request({ action: "finish", id: first.value.id, digest: "0".repeat(64) });
      assert.equal(failed.ok, false);
      assert.equal(service.browserTransfers.entries.size, 0);
      assert.equal((await start()).ok, true);
      await service.disconnect({ connectionId });
      assert.equal(service.browserTransfers.entries.size, 0);
      assert.ok(!readdirSync(sshd.sftpRoot).some(name => name.startsWith(".agy-upload-") || name === "sample"));
    });
  } finally {
    await service.dispose();
    await sshd.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
