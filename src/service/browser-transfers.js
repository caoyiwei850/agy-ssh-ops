import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { failResult } from "../envelope.js";
import { t } from "../i18n/core.js";

const CHUNK = 256 * 1024;
const ARCHIVE_TIMEOUT_MS = 120000;
const shQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
const position = z.number().int().nonnegative().safe();
const id = z.string().uuid();
const target = { connectionId: z.string().min(1), path: z.string().min(1).refine(p => !p.includes("\0")) };
export const browserTransferSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("upload"), ...target, size: position, overwrite: z.boolean() }),
  z.object({ action: z.literal("download"), ...target }),
  z.object({ action: z.literal("chunk"), id, offset: position, data: z.string().max(4 * Math.ceil(CHUNK / 3)).base64().optional() }),
  z.object({ action: z.literal("finish"), id, digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ action: z.literal("cancel"), id })
]);

// Register the temporary path for cleanup before calling pack(), even if tar fails.
export function downloadArchive(remotePath, mode, id = randomUUID()) {
  const type = mode & 0o170000;
  if (type === 0o100000) return null;
  if (type !== 0o040000) throw new Error(t("仅支持下载普通文件或文件夹"));
  if (!remotePath.startsWith("/")) throw new Error(t("文件夹下载仅支持绝对路径"));

  const cleanPath = remotePath.replace(/\/+$/, "") || "/";
  const base = cleanPath === "/" ? "root" : posix.basename(cleanPath);
  const parent = posix.dirname(cleanPath);
  const archivePath = `/tmp/.agy-download-${id}.tar.gz`;
  return {
    path: archivePath,
    filename: `${base}.tar.gz`,
    async pack(service, connection) {
      if (!connection.client || typeof service.collectExecOutput !== "function") {
        throw new Error(t("当前连接不支持远端打包下载文件夹"));
      }
      const tarArgs = cleanPath === "/"
        ? `--exclude='/proc' --exclude='/sys' --exclude='/dev' --exclude='/run' --exclude=${shQuote(archivePath)} --one-file-system -C / .`
        : `-C ${shQuote(parent)} -- ${shQuote(base)}`;
      const cmd = `command -v tar >/dev/null 2>&1 || { echo "__AGY_NO_TAR__" >&2; exit 127; }; umask 077 && tar -czf ${shQuote(archivePath)} ${tarArgs}`;
      const packed = await service.collectExecOutput(connection.client, cmd, ARCHIVE_TIMEOUT_MS);
      if (packed.timedOut) {
        throw new Error(t("打包文件夹超时（超过 120 秒），请尝试下载更小的子目录"));
      }
      if (packed.exitCode !== 0) {
        if (packed.stderr.includes("__AGY_NO_TAR__")) {
          throw new Error(t("远端服务器未安装 tar，暂不支持打包下载文件夹"));
        }
        const detail = packed.stderr.trim().slice(0, 240);
        throw new Error(detail ? t(`打包文件夹失败：${detail}`) : t(`打包文件夹失败（退出码 ${packed.exitCode ?? "unknown"}）`));
      }
    }
  };
}

// One open handle per transfer, bound to the original transport. Only the
// previous chunk is retained to replay a lost RPC response without double I/O.
export class BrowserTransfers {
  entries = new Map();
  disposed = false;
  constructor(service) { this.service = service; }

  async request(args) {
    const opening = args.action === "upload" || args.action === "download";
    let item = this.entries.get(args.id);
    if (opening) {
      if (this.disposed) return failResult("transfer-expired", "Service is closing");
      if (this.entries.size >= 16) return failResult("transfer-limit", "Too many active file transfers");
      const selected = this.service.resolveConnection(args.connectionId);
      if (!selected.ok) return selected;
      if (selected.connection.closing) return failResult("connection-lost", "Connection is closing");
      item = { ...args, id: randomUUID(), connection: selected.connection, offset: 0, hash: createHash("sha256") };
      this.entries.set(item.id, item);
    }
    if (!item) return failResult("transfer-expired", "Transfer expired or disconnected");
    if (item.closing) return failResult("transfer-expired", "Transfer is closing");
    if (item.busy) return failResult("transfer-busy", "Transfer still in progress");
    clearTimeout(item.timer);
    try {
      item.busy = this.run(item, args);
      const value = await item.busy;
      if (args.action === "finish" || args.action === "cancel") await this.release(item);
      else {
        item.timer = setTimeout(() => void this.release(item), 120000);
        item.timer.unref?.();
      }
      return { ok: true, value };
    } catch (error) {
      await this.release(item);
      return failResult(error.code === "target-exists" ? error.code : "transfer-failed", error.message);
    } finally { item.busy = null; }
  }

  async run(item, args) {
    if (args.action === "cancel") return { cancelled: true };
    const upload = item.action === "upload";
    if (!item.io) {
      const result = await this.service.requireSftp(item.connection);
      if (!result.ok) throw new Error(result.error.message);
      const sftp = result.sftp;
      item.channel = result;
      item.io = (method, ...params) => this.service.sftpDeadline(
        this.service.sftpCall(result, cb => sftp[method](...params, cb)));
      if (upload) {
        const partial = item.path.slice(0, item.path.lastIndexOf("/") + 1) + `.agy-upload-${item.id}.tmp`;
        item.handle = await item.io("open", partial, "wx", 0o600);
        item.partial = partial;
      } else {
        const archive = typeof sftp.stat === "function"
          ? downloadArchive(item.path, (await item.io("stat", item.path)).mode, item.id)
          : null;
        if (archive) {
          item.partial = archive.path;
          await archive.pack(this.service, item.connection);
        }
        item.handle = await item.io("open", archive?.path ?? item.path, "r");
        const stat = await item.io("fstat", item.handle);
        if (!Number.isSafeInteger(stat.size) || stat.size < 0 || (stat.mode & 0o170000) !== 0o100000)
          throw new Error(t("仅支持下载普通文件或文件夹"));
        item.size = stat.size;
        item.mtime = stat.mtime;
        return { id: item.id, size: item.size, chunkSize: CHUNK, ...(archive ? { filename: archive.filename, archive: true } : {}) };
      }
      return { id: item.id, size: item.size, chunkSize: CHUNK };
    }
    if (args.action === "chunk") {
      if (item.last?.offset === args.offset && args.data === item.last.data) return item.last.reply;
      const length = Math.min(CHUNK, item.size - item.offset);
      if (!length || args.offset !== item.offset || upload !== (args.data !== undefined))
        throw new Error("Invalid transfer offset or direction");
      const bytes = upload ? Buffer.from(args.data, "base64") : Buffer.alloc(length);
      if (bytes.length !== length) throw new Error("Invalid upload chunk length");
      if (upload) await item.io("write", item.handle, bytes, 0, length, item.offset);
      else {
        let filled = 0;
        while (filled < length) {
          const n = await item.io("read", item.handle, bytes, filled, length - filled, item.offset + filled);
          if (!n) throw new Error("Remote file ended early");
          filled += n;
        }
      }
      item.hash.update(bytes);
      item.offset += length;
      const reply = { offset: item.offset };
      if (!upload) reply.data = bytes.toString("base64");
      item.last = { offset: args.offset, data: args.data, reply };
      return reply;
    }
    if (item.offset !== item.size || item.hash.digest("hex") !== args.digest)
      throw new Error("Incomplete transfer or SHA-256 mismatch");
    const stat = await item.io("fstat", item.handle);
    if (stat.size !== item.size || (!upload && stat.mtime !== item.mtime)) throw new Error("Remote file changed");
    await item.io("close", item.handle);
    item.handle = null;
    if (upload) await this.commit(item);
    return { bytes: item.size };
  }

  async commit(item) {
    const exists = async () => {
      try { return await item.io("lstat", item.path); }
      catch (error) { if (error.code === 2) return null; throw error; }
    };
    const conflict = () => Object.assign(new Error(`Target already exists: ${item.path}`), { code: "target-exists" });
    const existing = await exists();
    if (existing && !item.overwrite) throw conflict();
    if (existing && (existing.mode & 0o170000) !== 0o100000) throw new Error("Cannot replace a non-regular file");
    if (existing) await item.io("chmod", item.partial, existing.mode & 0o777);
    // Standard SFTP v3 RENAME refuses existing targets. POSIX rename is
    // requested only for confirmed replacement. Never unlink the destination.
    try {
      if (existing) {
        try { await item.io("ext_openssh_rename", item.partial, item.path); }
        catch (error) {
          if (!error.message.includes("does not support this extended request")) throw error;
          await item.io("rename", item.partial, item.path);
        }
      } else await item.io("rename", item.partial, item.path);
    } catch (error) {
      if (!item.overwrite && error.code === 4 && await exists()) throw conflict();
      throw error;
    }
    item.partial = null;
  }

  async release(item) {
    if (!this.entries.delete(item.id)) return;
    clearTimeout(item.timer);
    if (item.handle) await item.io("close", item.handle).catch(() => {});
    if (item.partial) {
      await this.service.removeSftpPartial(item.channel, item.partial)
        .catch(() => this.service.log("Could not remove SFTP upload temporary file " + item.partial));
    }
  }

  async close(connection) {
    if (!connection) this.disposed = true;
    await Promise.all([...this.entries.values()].filter(item => !connection || item.connection === connection)
      .map(async item => {
        item.closing = true;
        await item.busy?.catch(() => {});
        await this.release(item);
      }));
  }
}
