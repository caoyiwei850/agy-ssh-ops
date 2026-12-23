/**
 * Native runtime context for SshOpsService without Cordis / Typert dependencies.
 */
import { FileStorageDomainManager } from "./storage-domain.js";
import { EncryptedCredentialsStore } from "./credentials-store.js";
import { ToolRegistry } from "./tool-registry.js";

export class HostRuntimeContext {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.storageDomain = new FileStorageDomainManager({ dataDir });
    this.credentials = new EncryptedCredentialsStore({ dataDir });
    this.tools = new ToolRegistry();
    this._effects = [];
    this._listeners = new Map();
    this._services = new Map();
  }

  provide(name, service) {
    this._services.set(name, service);
  }

  get(name) {
    return this._services.get(name);
  }

  effect(fn, label = "") {
    const dispose = fn();
    if (typeof dispose === "function") {
      this._effects.push({ dispose, label });
    }
    return () => {
      const idx = this._effects.findIndex((item) => item.dispose === dispose);
      if (idx !== -1) this._effects.splice(idx, 1);
      if (typeof dispose === "function") dispose();
    };
  }

  /** Optional capability hook: no-op unless all requested services are provided. */
  inject(deps, callback) {
    const list = Array.isArray(deps) ? deps : [];
    const available = list.every((dep) => this._services.has(dep));
    if (!available) return () => {};
    return callback(this) ?? (() => {});
  }

  on(eventName, handler) {
    let list = this._listeners.get(eventName);
    if (!list) {
      list = [];
      this._listeners.set(eventName, list);
    }
    list.push(handler);
    return () => {
      const idx = list.indexOf(handler);
      if (idx !== -1) list.splice(idx, 1);
    };
  }

  listeners(eventName) {
    return [...(this._listeners.get(eventName) ?? [])];
  }

  async dispose() {
    for (const { dispose } of [...this._effects].reverse()) {
      try { await dispose(); } catch {}
    }
    this._effects.length = 0;
    await this.credentials.flush();
    await this.storageDomain.closeAll();
  }
}
