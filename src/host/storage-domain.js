/**
 * Native file-backed storage domain manager for agy-ssh-ops.
 *
 * Replaces @deepseek-ai/dsh-storage-domain with zero external host dependencies.
 * Each domain persists atomically to `<dataDir>/storage/<name>.json` with
 * owner-only permissions (dir 0700, file 0600) and validates records via Zod.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";

export function domainTable(schema) {
  return { schema };
}

export function defineDomain({ name, version = 1, tables }) {
  if (!name || typeof name !== "string") throw new Error("Domain name is required");
  if (!tables || typeof tables !== "object") throw new Error("Domain tables are required");
  return { name, version, tables };
}

/** UI preferences domain (replaces browser localStorage in isolated MCP App iframes). */
export const uiPrefsRecordSchema = z.object({
  value: z.string(),
  updatedAt: z.string()
});

export const uiPrefsDomainSpec = defineDomain({
  name: "ssh_ops_ui_prefs",
  version: 1,
  tables: {
    prefs: domainTable(uiPrefsRecordSchema)
  }
});

function ensureSecureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { chmodSync(dirPath, 0o700); } catch {}
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

class FileDomainTable {
  constructor(schema, initialEntries, onMutate) {
    this.schema = schema;
    this.rows = new Map(initialEntries);
    this.onMutate = onMutate;
  }

  get(id) {
    const row = this.rows.get(id);
    return row === undefined ? undefined : structuredClone(row);
  }

  has(id) {
    return this.rows.has(id);
  }

  get size() {
    return this.rows.size;
  }

  async put(id, record) {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("Storage row id must be a non-empty string");
    }
    const parsed = this.schema ? this.schema.parse(record) : record;
    this.rows.set(id, structuredClone(parsed));
    await this.onMutate();
    return structuredClone(parsed);
  }

  async delete(id) {
    const deleted = this.rows.delete(id);
    if (deleted) await this.onMutate();
    return deleted;
  }

  *entries() {
    for (const [key, value] of this.rows.entries()) {
      yield [key, structuredClone(value)];
    }
  }

  *values() {
    for (const value of this.rows.values()) {
      yield structuredClone(value);
    }
  }

  *keys() {
    yield* this.rows.keys();
  }

  toJSON() {
    const obj = Object.create(null);
    for (const [key, value] of this.rows.entries()) {
      obj[key] = value;
    }
    return obj;
  }
}

class FileDomainHandle {
  constructor(spec, filePath) {
    this.spec = spec;
    this.filePath = filePath;
    this.tables = new Map();
    this.closed = false;
    this._writeChain = Promise.resolve();
    this._load();
  }

  _load() {
    let raw = null;
    if (existsSync(this.filePath)) {
      const content = readFileSync(this.filePath, "utf8");
      if (content.trim()) {
        raw = JSON.parse(content);
      }
    }
    const rawTables = raw && typeof raw.tables === "object" && raw.tables !== null ? raw.tables : {};
    for (const [tableName, tableDef] of Object.entries(this.spec.tables)) {
      const entries = [];
      const tableData = rawTables[tableName];
      if (tableData && typeof tableData === "object") {
        for (const [rowId, rowValue] of Object.entries(tableData)) {
          const parsed = tableDef.schema ? tableDef.schema.parse(rowValue) : rowValue;
          entries.push([rowId, parsed]);
        }
      }
      this.tables.set(tableName, new FileDomainTable(tableDef.schema, entries, () => this._persist()));
    }
  }

  _persist() {
    if (this.closed) return Promise.resolve();
    const run = async () => {
      if (this.closed) return;
      const tablesObj = Object.create(null);
      for (const [tableName, table] of this.tables.entries()) {
        tablesObj[tableName] = table.toJSON();
      }
      atomicWriteJson(this.filePath, {
        name: this.spec.name,
        version: this.spec.version,
        tables: tablesObj
      });
    };
    this._writeChain = this._writeChain.then(run, run);
    return this._writeChain;
  }

  table(tableName) {
    const t = this.tables.get(tableName);
    if (!t) throw new Error(`Table "${tableName}" does not exist in domain "${this.spec.name}"`);
    return t;
  }

  async flush() {
    await this._writeChain;
  }

  close() {
    this.closed = true;
  }
}

export class FileStorageDomainManager {
  constructor({ dataDir }) {
    if (!dataDir || typeof dataDir !== "string") {
      throw new Error("FileStorageDomainManager requires a dataDir");
    }
    this.dataDir = dataDir;
    this.storageDir = join(dataDir, "storage");
    ensureSecureDir(this.dataDir);
    ensureSecureDir(this.storageDir);
    this.openDomains = new Map();
  }

  async open(spec) {
    const filePath = join(this.storageDir, `${spec.name}.json`);
    const handle = new FileDomainHandle(spec, filePath);
    this.openDomains.set(spec.name, handle);
    return handle;
  }

  async closeAll() {
    for (const handle of this.openDomains.values()) {
      await handle.flush();
      handle.close();
    }
    this.openDomains.clear();
  }
}
