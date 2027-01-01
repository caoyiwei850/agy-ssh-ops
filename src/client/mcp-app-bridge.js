/**
 * Lightweight zero-dependency MCP Apps PostMessage client bridge.
 *
 * Implements the MCP Apps iframe <-> host JSON-RPC 2.0 wire protocol
 * (`2026-01-26`) without bundling `@modelcontextprotocol/ext-apps`,
 * `@modelcontextprotocol/sdk`, or `zod/v4` (~300 KiB savings per HTML view).
 */

export const LATEST_PROTOCOL_VERSION = "2026-01-26";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export function applyDocumentTheme(theme) {
  const el = document.documentElement;
  el.setAttribute("data-theme", theme);
  el.style.colorScheme = theme;
}

export function applyHostStyleVariables(variables, target = document.documentElement) {
  if (!variables || typeof variables !== "object") return;
  for (const [key, value] of Object.entries(variables)) {
    if (value !== undefined) {
      target.style.setProperty(key, value);
    }
  }
}

export class App {
  constructor(appInfo, capabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo;
    this._capabilities = capabilities;
    this._options = options ?? { autoResize: true };
    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;
    this._initializedSent = false;
    this._connected = false;
    this._nextId = 0;
    this._pending = new Map();
    this._eventTarget = null;
    this._eventSource = null;
    this._stopResize = null;

    this.ontoolresult = undefined;
    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;
    this.onteardown = undefined;

    this._onMessage = (event) => {
      if (this._eventSource && event.source !== this._eventSource) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

      // JSON-RPC response to an outgoing request
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = this._pending.get(msg.id);
        if (!entry) return;
        this._pending.delete(msg.id);
        if (entry.timer !== null) clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `MCP error ${msg.error.code ?? ""}`);
          if (msg.error.code !== undefined) err.code = msg.error.code;
          if (msg.error.data !== undefined) err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // JSON-RPC request from host
      if (msg.id !== undefined && typeof msg.method === "string") {
        void this._handleHostRequest(msg);
        return;
      }

      // JSON-RPC notification from host
      if (typeof msg.method === "string") {
        this._handleHostNotification(msg);
      }
    };
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  getHostContext() {
    return this._hostContext;
  }

  async connect(target = window.parent, source = window.parent, options) {
    if (this._connected) {
      throw new Error("App is already connected. Call close() before connecting again.");
    }
    this._eventTarget = target;
    this._eventSource = source;
    this._connected = true;
    this._initializedSent = false;
    window.addEventListener("message", this._onMessage);

    try {
      const result = await this._request(
        "ui/initialize",
        {
          appCapabilities: this._capabilities,
          appInfo: this._appInfo,
          protocolVersion: LATEST_PROTOCOL_VERSION
        },
        options
      );
      if (result === undefined) {
        throw new Error("Server sent invalid initialize result: undefined");
      }
      this._hostCapabilities = result.hostCapabilities;
      this._hostInfo = result.hostInfo;
      this._hostContext = result.hostContext;
      this._notify("ui/notifications/initialized");
      this._initializedSent = true;
      if (this._options?.autoResize !== false) {
        this._stopResize = this._setupSizeChangedNotifications();
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (this._stopResize) {
      this._stopResize();
      this._stopResize = null;
    }
    if (this._connected) {
      window.removeEventListener("message", this._onMessage);
      this._connected = false;
    }
    this._initializedSent = false;
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(new Error("MCP App connection closed"));
    }
  }

  async callServerTool(params, options) {
    if (!this._initializedSent) {
      console.warn("[mcp-app-bridge] App.callServerTool() called before connect() completed.");
    }
    if (typeof params === "string") {
      throw new Error(`callServerTool() expects an object as its first argument, got string ("${params}")`);
    }
    return await this._request("tools/call", params, {
      resetTimeoutOnProgress: true,
      ...options
    });
  }

  sendSizeChanged(params) {
    this._notify("ui/notifications/size-changed", params);
  }

  _send(message) {
    this._eventTarget?.postMessage(message, "*");
  }

  _notify(method, params) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    this._send(msg);
  }

  _request(method, params, options = {}) {
    const id = this._nextId++;
    const timeoutMs = typeof options?.timeout === "number" && options.timeout > 0
      ? options.timeout
      : DEFAULT_REQUEST_TIMEOUT_MS;
    const resetTimeoutOnProgress = options?.resetTimeoutOnProgress === true;

    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timeoutMs,
        resetTimeoutOnProgress,
        progressToken: params?._meta?.progressToken,
        timer: null,
        arm: () => {
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            if (!this._pending.delete(id)) return;
            reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }
      };
      entry.arm();
      this._pending.set(id, entry);

      const msg = { jsonrpc: "2.0", id, method };
      if (params !== undefined) msg.params = params;
      try {
        this._send(msg);
      } catch (err) {
        this._pending.delete(id);
        if (entry.timer !== null) clearTimeout(entry.timer);
        reject(err);
      }
    });
  }

  async _handleHostRequest(msg) {
    try {
      if (msg.method === "ping") {
        this._send({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }
      if (msg.method === "ui/resource-teardown") {
        const result = this.onteardown ? await this.onteardown(msg.params ?? {}) : {};
        this._send({ jsonrpc: "2.0", id: msg.id, result: result ?? {} });
        return;
      }
      this._send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` }
      });
    } catch (err) {
      this._send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: err?.message ?? String(err) }
      });
    }
  }

  _handleHostNotification(msg) {
    const params = msg.params;
    switch (msg.method) {
      case "ui/notifications/tool-result":
        this.ontoolresult?.(params);
        break;
      case "ui/notifications/host-context-changed":
        this._hostContext = { ...this._hostContext, ...params };
        this.onhostcontextchanged?.(params);
        break;
      case "ui/notifications/tool-input":
        this.ontoolinput?.(params);
        break;
      case "ui/notifications/tool-input-partial":
        this.ontoolinputpartial?.(params);
        break;
      case "ui/notifications/tool-cancelled":
        this.ontoolcancelled?.(params);
        break;
      case "notifications/progress": {
        const token = params?.progressToken;
        if (token !== undefined) {
          for (const entry of this._pending.values()) {
            if (entry.resetTimeoutOnProgress && entry.progressToken === token) {
              entry.arm();
            }
          }
        }
        break;
      }
    }
  }

  _setupSizeChangedNotifications() {
    if (typeof ResizeObserver === "undefined" || typeof requestAnimationFrame === "undefined") {
      return null;
    }
    let rafId = null;
    let lastWidth = 0;
    let lastHeight = 0;
    const report = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!this._connected) return;
        const root = document.documentElement;
        const prevHeight = root.style.height;
        root.style.height = "max-content";
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevHeight;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          this.sendSizeChanged({ width, height });
        }
      });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
    return () => {
      observer.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }
}
