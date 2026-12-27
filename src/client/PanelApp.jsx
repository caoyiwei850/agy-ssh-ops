import { startPoll } from "./poll.js";
/**
 * Antigravity `aux_pane` MCP App view (`ui://ssh-ops/panel.html`).
 *
 * Hosts the full interactive SSH workspace (Terminal / SFTP / Tunnels / Logs /
 * Database) plus an operator ApprovalBanner, per-conversation SSH target
 * binding based on the current Antigravity window.
 */
import * as React from "react";
import { useMcpHost } from "./useMcpHost.js";
import { SshPanel } from "./SshPanel.jsx";
import { ApprovalBanner } from "./ApprovalBanner.js";
import { useLanguage } from "./locale.js";
import { t } from "../i18n/core.js";

const { useEffect, useState } = React;

const shellStyles = {
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    width: "100%",
    minHeight: 0,
    background: "var(--dsw-alias-bg-layer-1, #14181d)",
    color: "var(--dsw-alias-label-primary, #d7dbe2)"
  },
  body: {
    flex: 1,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden"
  },
  status: {
    margin: "auto",
    padding: 20,
    fontSize: 12,
    color: "var(--dsw-alias-label-secondary, #9aa3af)",
    textAlign: "center"
  }
};

export function PanelApp() {
  useLanguage();
  const { ready, error, api, credentials, toolResult } = useMcpHost("SSH Terminal");
  const [polledConversationId, setPolledConversationId] = useState(undefined);
  const [conversationResolved, setConversationResolved] = useState(false);
  const toolConversationId = typeof toolResult?.conversationId === "string" && toolResult.conversationId.trim().length > 0
    ? toolResult.conversationId.trim()
    : undefined;
  const activeConversationId = toolConversationId ?? polledConversationId;
  useEffect(() => {
    if (!ready || !api) return;
    if (toolConversationId) {
      setConversationResolved(true);
      return;
    }
    return startPoll(async signal => {
      const current = await api.call("currentConversation").catch(() => null);
      if (!signal.aborted) {
        setPolledConversationId(current?.conversationId || undefined);
        setConversationResolved(true);
      }
    }, 1200);
  }, [ready, api, toolConversationId]);

  if (error) {
    return (
      <div style={shellStyles.root}>
        <div style={shellStyles.status}>{t("无法连接到 Antigravity MCP 服务：")}{error}</div>
      </div>
    );
  }

  if (!ready || !api || !conversationResolved) {
    return (
      <div style={shellStyles.root}>
        <div style={shellStyles.status}>{t("正在加载 SSH 终端…")}</div>
      </div>
    );
  }

  const viewId = activeConversationId ? `conv:${activeConversationId}` : "default";

  return (
    <div style={shellStyles.root}>
      <ApprovalBanner api={api} />

      <div style={shellStyles.body}>
        <SshPanel
          api={api}
          credentials={credentials}
          viewId={viewId}
          autoAdopt={false}
          conversationId={activeConversationId}
          openRequest={toolResult}
        />
      </div>
    </div>
  );
}
