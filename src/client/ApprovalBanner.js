import { startPoll } from "./poll.js";
/**
 * Operator approval banner for fail-closed dangerous commands and sensitive
 * terminal/log reads. Polls `ssh_ops_ui_approval` (app-only tool) and lets the
 * human operator click Allow Once or Reject.
 */
import * as React from "react";
import { t } from "../i18n/core.js";

const { useEffect, useState } = React;

const styles = {
  container: {
    flex: "none",
    maxHeight: "45vh",
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 6,
    padding: "8px 10px",
    background: "var(--color-background-warning, rgba(210, 153, 34, 0.14))",
    borderBottom: "1px solid var(--color-border-warning, #d29922)"
  },
  card: {
    display: "flex",
    flexDirection: "column",
    gap: 6
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 12,
    fontWeight: 600,
    color: "var(--color-text-warning, #e3b341)"
  },
  reason: {
    margin: 0,
    maxHeight: 180,
    overflowY: "auto",
    fontSize: 11,
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    color: "var(--dsw-alias-label-primary, #d7dbe2)",
    background: "var(--dsw-alias-bg-layer-1, rgba(0, 0, 0, 0.25))",
    padding: "6px 8px",
    borderRadius: 6,
    border: "1px solid var(--dsw-alias-border-l3, #2c3340)",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
  },
  actions: {
    display: "flex",
    flexShrink: 0,
    gap: 6,
    justifyContent: "flex-end"
  },
  allowBtn: {
    background: "var(--dsw-alias-button-primary-fill, #2d6cdf)",
    color: "var(--dsw-alias-label-primary-foreground, #ffffff)",
    border: "none",
    borderRadius: 5,
    padding: "4px 12px",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer"
  },
  rejectBtn: {
    background: "transparent",
    color: "var(--color-text-danger, #f85149)",
    border: "1px solid var(--color-border-danger, #f85149)",
    borderRadius: 5,
    padding: "4px 12px",
    fontSize: 11,
    cursor: "pointer"
  }
};

export function ApprovalBanner({ api, pollMs = 1500 }) {
  const [items, setItems] = useState([]);
  const decisionRevision = React.useRef(0);
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    if (!api?.approvalList) return;
    return startPoll(async signal => {
      const revision = decisionRevision.current;
      const res = await api.approvalList();
      if (signal.aborted || revision !== decisionRevision.current) return;
      const pending = Array.isArray(res?.pending) ? res.pending : [];
      setItems(prev => prev.length === pending.length && prev.every((item, i) => item.id === pending[i].id)
        ? prev : pending);
    }, pollMs, { hiddenMs: 6000 });
  }, [api, pollMs]);

  if (items.length === 0) return null;

  const decide = async (id, decision) => {
    setBusyId(id);
    try {
      await api.approvalDecide(id, decision);
      decisionRevision.current++;
      setItems((prev) => prev.filter((item) => item.id !== id));
    } catch {}
    finally {
      setBusyId(null);
    }
  };

  return React.createElement(
    "div",
    { style: styles.container, "data-testid": "agy-approval-banner" },
    items.map((item) =>
      React.createElement(
        "div",
        { key: item.id, style: styles.card },
        React.createElement(
          "div",
          { style: styles.header },
          React.createElement("span", null, `${t("待确认安全操作")} · ${item.toolName}`),
          React.createElement(
            "div",
            { style: styles.actions },
            React.createElement(
              "button",
              {
                type: "button",
                style: styles.rejectBtn,
                disabled: busyId === item.id,
                onClick: () => decide(item.id, "reject")
              },
              t("拒绝")
            ),
            React.createElement(
              "button",
              {
                type: "button",
                style: styles.allowBtn,
                disabled: busyId === item.id,
                onClick: () => decide(item.id, "allow")
              },
              t("批准一次")
            )
          )
        ),
        React.createElement("pre", { style: styles.reason }, item.reason)
      )
    )
  );
}
