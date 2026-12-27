import { createServer, createConnection } from "node:net";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { findReusableProfileConnection } from "../profile-connection.js";

const limit = 2 ** 20;
export function endpoint(dir, file='pool.sock') {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error("Require private IPC directory owned by current user");
  const path = join(realpathSync(resolve(dir)), file);
  if (Buffer.byteLength(path) > 103) throw Error("IPC path too long");
  return path;
}

function label(value) {
  if (typeof value !== "string" || !value.trim()) throw Error("Invalid resource label");
  return value;
}

// One synchronous projection, no credential lookups or connection side effects.
export function poolRows(service, extra) {
  const profiles = service.requireProfileTable();
  const groups = service.requireGroupTable();
  const live = new Map();
  for (const conn of service.connections.values()) {
    if (!live.has(conn.profileId)) live.set(conn.profileId, []);
    live.get(conn.profileId).push(conn);
  }
  return Array.from(profiles.entries(), ([id, target]) => {
    const conn=findReusableProfileConnection(live.get(id) ?? [], id, {
      reuseExisting: true, target, lookup: key => profiles.get(key)
    })
    return {
    name: label(target.name),
    group: target.groupId ? label(groups.get(target.groupId)?.name ?? "未分组") : null,
    reusable: Boolean(conn),
    ...extra?.(id,target,conn)
    }
  }).sort((a,b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

// Push one snapshot per connection. There is deliberately no request parser.
export async function servePool(service, dir) {
  const path = endpoint(dir);
  const clients = new Set();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    try {
      const data = JSON.stringify({ version: 1, rows: poolRows(service) });
      if (Buffer.byteLength(data) > limit) throw Error("Snapshot too large");
      socket.end(data);
    } catch { socket.destroy(); }
  });
  server.maxConnections = 8;
  server.listen(path);
  await once(server, "listening");
  const close = () => new Promise(done => {
    server.close(done);
    for (const socket of clients) socket.destroy();
  });
  try { chmodSync(path, 0o600); }
  catch (error) { await close(); throw error; }
  return close;
}

export async function readPool(dir) {
  const path = endpoint(dir);
  const stat = lstatSync(path);
  if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error("Unsafe pool socket");
  const socket = createConnection(path);
  const timer = setTimeout(() => socket.destroy(Error("Pool timeout")), 2000);
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of socket) {
      if ((size += chunk.length) > limit) throw Error("Snapshot too large");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data.version !== 1 || !Array.isArray(data.rows)) throw Error("Unsupported pool schema");
    return data.rows.map(({name, group, reusable}) => {
      if (typeof reusable !== "boolean") throw Error("Invalid pool status");
      return { name: label(name), group: group === null ? null : label(group), reusable };
    });
  } finally { clearTimeout(timer); socket.destroy(); }
}
