/**
 * Local 0600 AES-256-GCM encrypted credentials store for agy-ssh-ops.
 *
 * Replaces @deepseek-ai/dsh-credentials with a self-contained, cross-platform,
 * owner-only (dir 0700, files 0600) encrypted vault under `${PLUGIN_DATA}`:
 * - `.master.key`: 32-byte random key (hex, mode 0600)
 * - `credentials.enc.json`: per-entry AES-256-GCM ciphertext (mode 0600)
 *
 * No OS Keychain prompts; secrets never cross the model tool boundary.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CIPHER_ALGO = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;

export function credentialRef(name) {
  if (typeof name === "object" && name !== null && typeof name.key === "string") {
    return name;
  }
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("Credential reference key must be a non-empty string");
  }
  return Object.freeze({ kind: "credential", key: name });
}

function refKey(ref) {
  if (typeof ref === "string" && ref.trim().length > 0) return ref;
  if (ref && typeof ref === "object" && typeof ref.key === "string" && ref.key.trim().length > 0) {
    return ref.key;
  }
  throw new Error("Invalid credential reference");
}

function ensureSecureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { chmodSync(dirPath, 0o700); } catch {}
}

function atomicWriteSecure(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

export class EncryptedCredentialsStore {
  constructor({ dataDir }) {
    if (!dataDir || typeof dataDir !== "string") {
      throw new Error("EncryptedCredentialsStore requires a dataDir");
    }
    this.dataDir = dataDir;
    ensureSecureDir(this.dataDir);
    this.keyFilePath = join(this.dataDir, ".master.key");
    this.vaultFilePath = join(this.dataDir, "credentials.enc.json");
    this.masterKey = this._loadOrCreateMasterKey();
    /** key -> { iv: base64, tag: base64, ct: base64, updatedAt: iso } */
    this.entries = new Map();
    this._writeChain = Promise.resolve();
    this._loadVault();
  }

  _loadOrCreateMasterKey() {
    if (existsSync(this.keyFilePath)) {
      const hex = readFileSync(this.keyFilePath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length !== KEY_BYTES) {
        throw new Error(`Invalid master key length in ${this.keyFilePath}`);
      }
      try { chmodSync(this.keyFilePath, 0o600); } catch {}
      return buf;
    }
    const buf = randomBytes(KEY_BYTES);
    atomicWriteSecure(this.keyFilePath, buf.toString("hex") + "\n");
    return buf;
  }

  _loadVault() {
    if (!existsSync(this.vaultFilePath)) return;
    const raw = readFileSync(this.vaultFilePath, "utf8").trim();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const items = parsed && typeof parsed.entries === "object" && parsed.entries !== null ? parsed.entries : {};
    for (const [key, entry] of Object.entries(items)) {
      if (entry && typeof entry.iv === "string" && typeof entry.tag === "string" && typeof entry.ct === "string") {
        this.entries.set(key, entry);
      }
    }
  }

  _encrypt(key, plaintext) {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(CIPHER_ALGO, this.masterKey, iv);
    cipher.setAAD(Buffer.from(key, "utf8"));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
      updatedAt: new Date().toISOString()
    };
  }

  _decrypt(key, entry) {
    const decipher = createDecipheriv(CIPHER_ALGO, this.masterKey, Buffer.from(entry.iv, "base64"));
    decipher.setAAD(Buffer.from(key, "utf8"));
    decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(entry.ct, "base64")),
      decipher.final()
    ]);
    return pt.toString("utf8");
  }

  _persist() {
    const run = async () => {
      const entriesObj = Object.create(null);
      for (const [k, v] of this.entries.entries()) {
        entriesObj[k] = v;
      }
      const payload = JSON.stringify({
        version: 1,
        cipher: CIPHER_ALGO,
        entries: entriesObj
      }, null, 2) + "\n";
      atomicWriteSecure(this.vaultFilePath, payload);
    };
    this._writeChain = this._writeChain.then(run, run);
    return this._writeChain;
  }

  async describe(ref) {
    const key = refKey(ref);
    const entry = this.entries.get(key);
    return {
      key,
      configured: entry !== undefined,
      ...(entry?.updatedAt ? { updatedAt: entry.updatedAt } : {})
    };
  }

  async resolve(ref) {
    const key = refKey(ref);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return { value: undefined };
    }
    const value = this._decrypt(key, entry);
    return { value };
  }

  async set(ref, value) {
    const key = refKey(ref);
    if (typeof value !== "string") {
      return { ok: false, error: { code: "invalid-secret", message: "Credential value must be a string" } };
    }
    this.entries.set(key, this._encrypt(key, value));
    await this._persist();
    return { ok: true };
  }

  async unset(ref) {
    const key = refKey(ref);
    if (this.entries.delete(key)) {
      await this._persist();
    }
    return { ok: true };
  }

  async flush() {
    await this._writeChain;
  }
}
