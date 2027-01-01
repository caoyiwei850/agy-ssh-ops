/**
 * Shared Antigravity MCP App lifecycle hook.
 *
 * Strictly registers handlers BEFORE `app.connect()`, applies host theme &
 * CSS variables, syncs host locale, hydrates ServerBackedStorage, and exposes
 * `{ ready, error, app, api, credentials, capabilities, toolResult }`.
 */
import * as React from "react";
import { App, applyDocumentTheme, applyHostStyleVariables } from "./mcp-app-bridge.js";
import { createAntigravityCredentials, createAntigravitySshApi } from "./mcp-api.js";
import { installServerBackedStorage } from "./server-storage.js";
import { setLanguage } from "./locale.js";

const { useEffect, useRef, useState } = React;

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    try {
      document.documentElement.dataset.theme = ctx.theme;
      document.documentElement.classList.toggle("dark", ctx.theme === "dark");
      document.documentElement.classList.toggle("light", ctx.theme === "light");
    } catch {}
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (typeof ctx.locale === "string" && ctx.locale.length > 0) {
    const lang = ctx.locale.toLowerCase().startsWith("zh") ? "zh" : "en";
    setLanguage(lang);
  }
}

export function useMcpHost(appName, options = {}) {
  const onConnectedRef = useRef(options.onConnected);
  onConnectedRef.current = options.onConnected;

  const [state, setState] = useState({
    ready: false,
    error: null,
    app: null,
    api: null,
    credentials: null,
    capabilities: {},
    toolResult: null,
    initResult: null
  });

  useEffect(() => {
    let alive = true;
    const app = new App({ name: appName, version: typeof __DSH_SSH_OPS_VERSION__ !== "undefined" ? __DSH_SSH_OPS_VERSION__ : "0.2.0" }, {});

    app.ontoolresult = (result) => {
      if (!alive) return;
      setState((prev) => ({ ...prev, toolResult: result?.structuredContent ?? null }));
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
    };

    (async () => {
      try {
        await app.connect();
        if (!alive) return;
        const ctx = app.getHostContext?.();
        applyHostContext(ctx);
        const capabilities = app.getHostCapabilities?.() ?? {};
        const api = createAntigravitySshApi(app);
        const credentials = createAntigravityCredentials(app);

        // Hydrate ServerBackedStorage, language preference, and caller bootstrap data in parallel.
        const onConnected = onConnectedRef.current;
        const [, langRes, initResult] = await Promise.all([
          installServerBackedStorage(api),
          api.languageGet().catch(() => null),
          onConnected ? Promise.resolve().then(() => onConnected(api)).catch(() => null) : Promise.resolve(null)
        ]);
        if (langRes?.language && langRes.autoApplySystemLanguage === false) {
          setLanguage(langRes.language);
        }

        if (!alive) return;
        setState((prev) => ({
          ...prev,
          ready: true,
          error: null,
          app,
          api,
          credentials,
          capabilities,
          initResult: initResult ?? null
        }));
      } catch (err) {
        if (!alive) return;
        setState((prev) => ({
          ...prev,
          ready: false,
          error: err?.message ?? String(err)
        }));
      }
    })();

    return () => {
      alive = false;
      app.close();
    };
  }, [appName]);

  return state;
}
