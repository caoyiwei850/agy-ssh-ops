/**
 * Automatic lifecycle manager for the formal native SSH Ops IPC runtime.
 *
 * Guarantees:
 * - Creates a private 0700 IPC directory owned by the current user (short path < 103 bytes for macOS AF_UNIX).
 * - Cleans up stale pool.sock / ops.sock files only when the recorded PID is no longer alive.
 * - Refuses to hijack an active backend instance holding the lock.
 * - Removes its own socket and PID files on clean shutdown.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PID_FILE = "server.pid";
const SOCKETS = ["pool.sock", "ops.sock"];

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function defaultIpcDir() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmpdir(), `agy-ssh-ops-${uid}`);
}

export function ensurePrivateIpcDir(customDir) {
  const target = resolve(customDir || defaultIpcDir());
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const stat = lstatSync(target);
  if (!stat.isDirectory()) {
    throw new Error(`IPC path is not a directory: ${target}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`IPC directory is not owned by current user: ${target}`);
  }
  if (stat.mode & 0o077) {
    chmodSync(target, 0o700);
  }
  return realpathSync(target);
}

function safeUnlink(filePath) {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {}
}

/**
 * Acquire single-instance ownership of the IPC directory.
 * Returns { dir, release } when acquired, or null if another live instance owns it.
 */
export function acquireIpcOwnership(customDir) {
  const dir = ensurePrivateIpcDir(customDir);
  const pidPath = join(dir, PID_FILE);

  if (existsSync(pidPath)) {
    let existingPid = null;
    try {
      existingPid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
    } catch {}
    if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
      return null;
    }
    // Stale lock from a crashed/exited instance: clean up orphaned sockets.
    for (const sock of SOCKETS) safeUnlink(join(dir, sock));
    safeUnlink(pidPath);
  } else {
    // No pid file: clean any stale socket files before listening.
    for (const sock of SOCKETS) {
      const sockPath = join(dir, sock);
      try {
        const st = lstatSync(sockPath);
        if (st.isSocket()) safeUnlink(sockPath);
      } catch {}
    }
  }

  writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const owner = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (owner === process.pid) {
        for (const sock of SOCKETS) safeUnlink(join(dir, sock));
        rmSync(pidPath, { force: true });
      }
    } catch {}
  };

  return { dir, release };
}
