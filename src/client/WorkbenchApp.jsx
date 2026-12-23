/**
 * Antigravity `global` full-page MCP App view (`ui://ssh-ops/workbench.html`).
 *
 * Dedicated to managing SSH resources, groups, shared credentials, OpenSSH
 * imports, encrypted backups, AI safety policies, and feature toggles.
 * (Terminal/SFTP/Database interaction lives in the right-side SSH Terminal pane,
 * which already supports native fullscreen expansion.)
 */
import * as React from "react";
import { useMcpHost } from "./useMcpHost.js";
import { SshResources } from "./SshResources.jsx";
import { ApprovalBanner } from "./ApprovalBanner.js";
import { useLanguage } from "./locale.js";
import { t } from "../i18n/core.js";

const styles = {
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    width: "100%",
    minHeight: 0,
    background: "var(--dsw-alias-bg-layer-1, #14181d)",
    color: "var(--dsw-alias-label-primary, #d7dbe2)"
  },
  resourcesContainer: {
    flex: 1,
    minHeight: 0,
    overflow: "auto",
    padding: "16px 20px",
    maxWidth: 1100,
    width: "100%",
    margin: "0 auto"
  },
  status: {
    margin: "auto",
    padding: 24,
    fontSize: 12,
    color: "var(--dsw-alias-label-secondary, #9aa3af)"
  }
};

export function WorkbenchApp() {
  useLanguage();
  const { ready, error, api, credentials } = useMcpHost("SSH Ops");

  if (error) {
    return (
      <div style={styles.root}>
        <div style={styles.status}>{t("无法连接到 Antigravity MCP 服务：")}{error}</div>
      </div>
    );
  }

  if (!ready || !api) {
    return (
      <div style={styles.root}>
        <div style={styles.status}>{t("正在加载 SSH 资源…")}</div>
      </div>
    );
  }

  return (
    <div style={styles.root}>
      <ApprovalBanner api={api} />
      <div style={styles.resourcesContainer}>
        <SshResources api={api} credentials={credentials} />
      </div>
    </div>
  );
}
