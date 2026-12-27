/**
 * Server-backed synchronous Storage shim for isolated MCP App iframes.
 *
 * Antigravity renders each MCP App view on a fresh isolated origin where
 * `localStorage` is unavailable or discarded on close/reload. This shim loads
 * all persisted preferences from the MCP server once at startup, serves
 * synchronous `getItem`/`setItem`/`removeItem` from an in-memory Map, and
 * flushes mutations back via `ssh_ops_ui_prefs` with 250ms debounce.
 */

import { refreshDisplaySettings } from "./terminal-display/settings.js";

export class ServerBackedStorage {
  constructor(api, initialEntries = {}) {
    this.api = api;
    this.map = new Map(Object.entries(initialEntries));
    this.dirtySet = new Map();
    this.dirtyRemove = new Set();
    this.timer = null;
  }

  get length() {
    return this.map.size;
  }

  key(index) {
    return [...this.map.keys()][index] ?? null;
  }

  getItem(key) {
    const k = String(key);
    return this.map.has(k) ? this.map.get(k) : null;
  }

  setItem(key, value) {
    const k = String(key);
    const v = String(value);
    this.map.set(k, v);
    this.dirtyRemove.delete(k);
    this.dirtySet.set(k, v);
    this._scheduleFlush();
  }

  removeItem(key) {
    const k = String(key);
    if (!this.map.delete(k)) return;
    this.dirtySet.delete(k);
    this.dirtyRemove.add(k);
    this._scheduleFlush();
  }

  clear() {
    for (const k of this.map.keys()) {
      this.dirtyRemove.add(k);
    }
    this.map.clear();
    this.dirtySet.clear();
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, 250);
  }

  async flush() {
    if (this.dirtySet.size === 0 && this.dirtyRemove.size === 0) return;
    const set = Object.fromEntries(this.dirtySet.entries());
    const remove = [...this.dirtyRemove.values()];
    this.dirtySet.clear();
    this.dirtyRemove.clear();
    await this.api.uiPrefsPatch({ set, remove });
  }
}

/**
 * Hydrate preferences from the MCP Server and attach the Storage shim to
 * `globalThis.localStorage` so existing client modules persist seamlessly.
 */
export async function installServerBackedStorage(api) {
  let entries = {};
  try {
    const loaded = await api.uiPrefsLoad();
    if (loaded && typeof loaded.entries === "object" && loaded.entries !== null) {
      entries = loaded.entries;
    }
  } catch {}
  const storage = new ServerBackedStorage(api, entries);
  try {
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true
    });
  } catch {}
  // Modules imported before app.connect() ran may have initialized snapshots
  // against the empty iframe localStorage; sync them now that the shim is live.
  refreshDisplaySettings();
  return storage;
}
