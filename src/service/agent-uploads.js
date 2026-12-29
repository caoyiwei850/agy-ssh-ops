/** Agent uploads, journal ownership, recovery and cleanup. */
import { randomUUID } from "node:crypto";
import { fail } from "../envelope.js";
import { stat as fsStat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { splitRemotePath } from "../sftp-dir.js";
import { uploadPipeline } from "../sftp-pipeline.js";
import { readRemoteDigest } from "../sftp-remote-digest.js";
import { hasInteractiveTerminal, scheduleUploadWrite } from "../ssh-upload-scheduling.js";
import { hashTransferStream, transferConnectionIdentity } from "../transfer-tasks.js";

const DEDICATED_UPLOAD_BYTES = 10 * 1024 * 1024;

export class AgentUploadMethods {
  /** Agent upload: a unique remote partial and a resumable acknowledged prefix. */
  async sftpUploadLocalFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tasks = this.transferTasks;
    try { await tasks.load(); } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
    tasks.attach(selected.connectionId ?? conn.id, conn);
    const previous = request.resumeId ? tasks.entries.get(request.resumeId) : null;
    if (request.resumeId && (!previous || previous.connectionId !== conn.id || previous.source !== request.localPath || previous.target !== request.remotePath || previous.status === "running" || previous.status === "done")) {
      return { ok: false, error: fail("sftp-resume-invalid", "Resume task not found, already running, or does not match the source and destination") };
    }
    const task = previous ?? tasks.start({ connectionId: conn.id, identity: transferConnectionIdentity(conn), source: request.localPath, target: request.remotePath, partial: `${request.remotePath}.dsh-upload-${randomUUID()}.tmp`, total: 0, digest: "", checkpoint: 0 });
    if (previous) { task.status = "running"; task.error = ""; task.controller = new AbortController(); }
    const signal = task.controller.signal;
    const relay = () => task.controller.abort(request.signal?.reason);
    if (request.signal?.aborted) relay();
    else request.signal?.addEventListener("abort", relay, { once: true });
    const initialCheckpoint = task.checkpoint;
    let dedicated;
    try {
      const stat = await fsStat(task.source);
      if (!stat.isFile()) throw new Error("Source is not a file");
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("Source file size is unsupported");
      if (previous && stat.size !== task.total) throw new Error("Source file size changed; resume refused");
      task.total = stat.size;
      const digest = await hashTransferStream(createReadStream(task.source), signal);
      if (previous && task.digest && digest !== task.digest) throw new Error("Source file changed; resume refused");
      task.digest = digest;
      if (tasks.journalPath && !task.identity) throw new Error("Cannot record the transfer safely without the server identity");
      // A failed resume claim must not let later checkpoints overwrite a
      // different runtime's copy of the task.
      if (previous) tasks.ownedIds.add(task.id);
      try { await tasks.persist(); }
      catch (error) {
        if (previous) tasks.ownedIds.delete(task.id);
        throw error;
      }
      if (task.total >= DEDICATED_UPLOAD_BYTES && hasInteractiveTerminal(conn)) {
        dedicated = await this.openUploadConnection(conn, signal);
      }
      const transport = dedicated?.connection ?? conn;
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.sftpDeadline(this.assertRemoteWorkspaceTarget(transport, request.remoteWorkspaceRoot, task.target), signal);
        await this.sftpDeadline(this.assertRemoteWorkspaceTarget(transport, request.remoteWorkspaceRoot, task.partial), signal);
      }
      let attempts = 0;
      for (;;) {
        if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
        const prepared = dedicated ? { ok: true, sftp: transport.sftp } : await this.requireSftp(conn);
        if (!prepared.ok) throw new Error(prepared.error.message);
        const sftp = prepared.sftp;
        // statvfs is optional and does not require an SSH shell. Unsupported
        // servers keep working; a responsive insufficient-space result fails early.
        if (task.checkpoint === 0 && typeof sftp.ext_openssh_statvfs === "function") {
          let stats;
          let timer;
          try {
            const parent = splitRemotePath(task.target).parent || "/";
            stats = await Promise.race([
              this.sftpCall(prepared, (cb) => sftp.ext_openssh_statvfs(parent, cb)),
              new Promise((resolve) => { timer = setTimeout(resolve, 2000); })
            ]);
          } catch { /* Extension unavailable: let the write report real errors. */ }
          finally { clearTimeout(timer); }
          const available = Number(stats?.f_bavail) * Number(stats?.f_frsize);
          if (Number(stats?.f_frsize) > 0 && Number.isFinite(available) && available < task.total) throw new Error(`Remote disk has ${available} bytes available; ${task.total} required`);
        }
        if (task.checkpoint > 0) {
          const remoteStat = await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.stat(task.partial, cb)), signal);
          if (remoteStat.size < task.checkpoint) throw new Error("Remote partial is shorter than the checkpoint; resume refused");
          const localPrefix = await hashTransferStream(createReadStream(task.source, { start: 0, end: task.checkpoint - 1 }), signal);
          const remotePrefix = await hashTransferStream(sftp.createReadStream(task.partial, { start: 0, end: task.checkpoint - 1 }), signal);
          if (localPrefix !== remotePrefix) throw new Error("Remote partial does not match the source; resume refused");
        }
        try {
          tasks.beginAttempt(task);
          await uploadPipeline(sftp, task.source, task.partial, {
            signal,
            start: task.checkpoint,
            ...(hasInteractiveTerminal(transport) ? { window: 4 } : {}),
            onProgress: (sent) => tasks.progress(task, sent),
            scheduleWrite: (write) => scheduleUploadWrite(transport, signal, () => this.sftpDeadline(write()))
          });
          if (await hashTransferStream(createReadStream(task.source), signal) !== task.digest) throw new Error("Source file changed during upload; commit refused");
          const remoteDigest = await readRemoteDigest(transport.client, sftp, task.partial, {
            signal,
            timeoutMs: Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000)
          });
          const verifiedDigest = remoteDigest ?? await hashTransferStream(sftp.createReadStream(task.partial), signal);
          if (verifiedDigest !== task.digest) throw new Error("Remote file verification failed; commit refused");
          if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
          if (typeof sftp.ext_openssh_rename === "function") {
            try { await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.ext_openssh_rename(task.partial, task.target, cb))); }
            catch (error) {
              if (error.message !== "Server does not support this extended request") throw error;
              await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb)));
            }
          } else await this.sftpDeadline(this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb)));
          task.status = "done";
          task.sent = task.total;
          return { ok: true, value: { taskId: task.id, source: task.source, target: task.target, bytes: task.total, resumed: initialCheckpoint > 0 || attempts > 0, startOffset: initialCheckpoint } };
        } catch (error) {
          if (dedicated || signal.aborted || !conn.dead || attempts >= 3) throw error;
          attempts += 1;
          if (!(await this.ensureAlive(conn))) throw error;
        }
      }
    } catch (error) {
      task.status = signal.aborted ? "cancelled" : "failed";
      task.error = error.message;
      return { ok: false, error: fail(signal.aborted ? "sftp-upload-cancelled" : "sftp-upload-failed", `${error.message} (task ${task.id})`) };
    } finally {
      dedicated?.close();
      delete task.rate;
      request.signal?.removeEventListener("abort", relay);
      tasks.prune();
      try { await tasks.persist(); } catch (error) { try { console.warn("[dsh-ssh-ops] Could not save transfer journal:", error.message); } catch {} }
      tasks.releaseIfIdle();
    }
  }

  async sftpTransferList(request) {
    try {
      await this.transferTasks.load();
      if (request.connectionId !== undefined) {
        this.transferTasks.attach(request.connectionId, this.connections?.get(request.connectionId));
        return { ok: true, value: { transfers: this.transferTasks.list(request.connectionId) } };
      }
      for (const [id, connection] of this.connections) {
        if (!connection.dead && !connection.closing) this.transferTasks.attach(id, connection);
      }
      const transfers = this.transferTasks.list().map((task) => {
        const conn = this.connections.get(task.connectionId);
        let server = conn ? `${conn.name || conn.host} · ${conn.username}@${conn.host}:${conn.port}` : undefined;
        if (server === undefined) {
          try {
            const [host, port, username] = JSON.parse(this.transferTasks.entries.get(task.id)?.identity);
            server = `${username}@${host}:${port}`;
          } catch { /* Older journal entries may lack an identity. */ }
        }
        return {
          ...task,
          connectionId: conn && !conn.dead && !conn.closing ? task.connectionId : null,
          source: task.source.split(/[\\/]/).pop(),
          ...(server ? { server } : {})
        };
      });
      return { ok: true, value: { transfers } };
    } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
  }

  async sftpTransferResume({ connectionId, id }) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    const tasks = this.transferTasks;
    try {
      await tasks.load();
      tasks.attach(connectionId, selected.connection);
    } catch {
      return { ok: false, error: fail("sftp-transfer-journal", "Could not read the transfer journal") };
    }
    const task = tasks.entries.get(id);
    const identity = transferConnectionIdentity(selected.connection);
    if (!task || !identity || task.identity !== identity || task.connectionId !== connectionId
      || selected.connection.dead || selected.connection.closing || this.resumingUploads?.has(id)
      || (task.status !== "failed" && task.status !== "cancelled")) {
      return { ok: false, error: fail("sftp-resume-invalid", "Connect to the original server before resuming this upload") };
    }
    this.resumingUploads ??= new Set();
    this.resumingUploads.add(id);
    void this.sftpUploadLocalFile({ connectionId, localPath: task.source, remotePath: task.target, resumeId: id })
      .then((result) => { if (!result.ok) task.error = result.error.message; })
      .catch(() => { task.error = "Could not resume upload"; })
      .finally(() => this.resumingUploads.delete(id));
    return { ok: true, value: { taskId: id } };
  }

  async sftpTransferDiscard(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    let claimedTask;
    let candidate;
    try {
      await this.transferTasks.load();
      this.transferTasks.attach(selected.connectionId, selected.connection);
      const task = this.transferTasks.entries.get(request.id);
      if (!task || task.connectionId !== selected.connectionId || this.resumingUploads?.has(request.id) || task.status === "running" || task.status === "done") return { ok: false, error: fail("sftp-transfer-invalid", "Transfer not found, active, or on another server") };
      const suffix = task.partial.startsWith(`${task.target}.dsh-upload-`) ? task.partial.slice(`${task.target}.dsh-upload-`.length) : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(suffix)) return { ok: false, error: fail("sftp-transfer-invalid", "Refusing to remove an unrecognized partial path") };
      candidate = task;
      task.status = "running";
      this.transferTasks.ownedIds.add(task.id);
      await this.transferTasks.persist();
      claimedTask = task;
      const sftp = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!sftp.ok) throw new Error(sftp.error.message);
      await this.removeSftpPartial(sftp, task.partial);
      this.transferTasks.removedIds.add(task.id);
      this.transferTasks.ownedIds.delete(task.id);
      await this.transferTasks.persist();
      this.transferTasks.entries.delete(task.id);
      return { ok: true, value: { discarded: true } };
    } catch (error) {
      if (claimedTask) {
        claimedTask.status = "failed";
        this.transferTasks.removedIds.delete(claimedTask.id);
        this.transferTasks.ownedIds.add(claimedTask.id);
        try { await this.transferTasks.persist(); } catch {}
      } else if (candidate) {
        candidate.status = "failed";
        this.transferTasks.ownedIds.delete(candidate.id);
      }
      return { ok: false, error: fail("sftp-transfer-discard-failed", error.message) };
    }
  }

  sftpTransferCancel(request) {
    return { ok: true, value: { cancelled: this.transferTasks.cancel(request.id, request.connectionId) } };
  }
}
