/**
 * Antigravity `aux_pane` MCP App view (`ui://ssh-ops/panel.html`).
 *
 * Hosts the full interactive SSH workspace (Terminal / SFTP / Tunnels / Logs /
 * Database) plus an operator ApprovalBanner, per-conversation SSH target
 * binding (sourced from lifecycle hooks), and toolbar conversation-context sync.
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
  bar: {
    flex: "none",
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "4px 8px",
    borderBottom: "1px solid var(--dsw-alias-border-l3, #262b33)",
    background: "var(--dsw-alias-bg-layer-2, #1b2028)"
  },
  convLabel: {
    flex: "none",
    fontSize: 11,
    color: "var(--dsw-alias-label-secondary, #9aa3af)"
  },
  convSelect: {
    minWidth: 0,
    maxWidth: 260,
    flex: "0 1 240px",
    background: "var(--dsw-alias-bg-layer-1, #14181d)",
    color: "var(--dsw-alias-label-primary, #d7dbe2)",
    border: "1px solid var(--dsw-alias-border-l4, #3a4250)",
    borderRadius: 5,
    padding: "2px 6px",
    fontSize: 11,
    outline: "none",
    cursor: "pointer"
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

function formatConversationLabel(item) {
  const shortId = item.conversationId.slice(0, 8);
  const prefix = item.pinnedConnectionId ? "📌 " : "";
  const title = item.title ? item.title.slice(0, 26) : shortId;
  return item.title ? `${prefix}${title} (${shortId})` : `${prefix}${shortId}`;
}

export function PanelApp() {
  useLanguage();
  const { ready, error, api, credentials, toolResult } = useMcpHost("SSH Terminal");
  const [conversations, setConversations] = useState([]);
  const [latestConversationId, setLatestConversationId] = useState(null);
  const [manualConversationId, setManualConversationId] = useState(null);

  const toolConversationId = typeof toolResult?.conversationId === "string" && toolResult.conversationId.length > 0
    ? toolResult.conversationId
    : null;

  const activeConversationId = manualConversationId ?? toolConversationId ?? latestConversationId ?? undefined;

  useEffect(() => {
    if (toolConversationId) {
      setManualConversationId(null);
    }
  }, [toolConversationId]);

  useEffect(() => {
    if (!ready || !api?.conversationList) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await api.conversationList();
        if (!alive) return;
        setLatestConversationId(res?.latestConversationId ?? null);
        setConversations(Array.isArray(res?.conversations) ? res.conversations : []);
      } catch {}
    };
    void poll();
    const timer = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [ready, api]);

  if (error) {
    return (
      <div style={shellStyles.root}>
        <div style={shellStyles.status}>{t("无法连接到 Antigravity MCP 服务：")}{error}</div>
      </div>
    );
  }

  if (!ready || !api) {
    return (
      <div style={shellStyles.root}>
        <div style={shellStyles.status}>{t("正在加载 SSH 终端…")}</div>
      </div>
    );
  }

  const showConversationSelector = conversations.length > 1;

  return (
    <div style={shellStyles.root}>
      {showConversationSelector && (
        <div style={shellStyles.bar}>
          <span style={shellStyles.convLabel}>{t("绑定对话")}</span>
          <select
            style={shellStyles.convSelect}
            value={activeConversationId ?? ""}
            aria-label={t("选择要绑定 SSH 目标的对话")}
            onChange={(e) => setManualConversationId(e.target.value || null)}
          >
            {conversations.map((item) => (
              <option key={item.conversationId} value={item.conversationId}>
                {formatConversationLabel(item)}
              </option>
            ))}
          </select>
        </div>
      )}

      <ApprovalBanner api={api} />

      <div style={shellStyles.body}>
        <SshPanel
          api={api}
          credentials={credentials}
          conversationId={activeConversationId}
          openRequest={toolResult}
        />
      </div>
    </div>
  );
}
