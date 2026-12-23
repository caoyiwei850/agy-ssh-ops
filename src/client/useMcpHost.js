/**
 * Shared Antigravity MCP App lifecycle hook.
 *
 * Strictly registers handlers BEFORE `app.connect()`, applies host theme &
 * CSS variables, syncs host locale, hydrates ServerBackedStorage, and exposes
 * `{ ready, error, app, api, credentials, capabilities, toolResult }`.
 */
import * as React from "react";
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { createAntigravityCredentials, createAntigravitySshApi } from "./mcp-api.js";
import { installServerBackedStorage } from "./server-storage.js";
import { setLanguage } from "./locale.js";
import { startAgentConnectionPoll } from "./agent-connection-poll.js";
import { sshUiAnnounceAgentConnections } from "./store.js";

const { useEffect, useState } = React;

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

export function useMcpHost(appName) {
  const [state, setState] = useState({
    ready: false,
    error: null,
    app: null,
    api: null,
    credentials: null,
    capabilities: {},
    toolResult: null
  });

  useEffect(() => {
    let alive = true;
    let stopPoll = null;
    const app = new App({ name: appName, version: "0.1.0" }, {});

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

        // Sync stored language preference & hydrate ServerBackedStorage before rendering UI.
        await installServerBackedStorage(api);
        try {
          const langRes = await api.languageGet();
          if (langRes?.language && langRes.autoApplySystemLanguage === false) {
            setLanguage(langRes.language);
          }
        } catch {}

        if (!alive) return;
        stopPoll = startAgentConnectionPoll({
          api,
          onAgentConnections: (conns) => sshUiAnnounceAgentConnections(conns)
        });

        setState((prev) => ({
          ...prev,
          ready: true,
          error: null,
          app,
          api,
          credentials,
          capabilities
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
      try { stopPoll?.(); } catch {}
    };
  }, [appName]);

  return state;
}
