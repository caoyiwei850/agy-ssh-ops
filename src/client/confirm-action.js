import { t } from "../i18n/core.js";

// Sandboxed MCP views can suppress window.confirm without showing a prompt.
export function confirmAction(message) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", t("确认"));
    dialog.style.cssText = "max-width:min(420px,85vw);box-sizing:border-box;border:1px solid #8886;border-radius:12px;background:var(--dsw-alias-bg-layer-2,#1b2028);color:var(--dsw-alias-label-primary,#eee);padding:20px;font:14px/1.6 system-ui";
    const body = document.createElement("div");
    body.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:18px";
    body.textContent = message;
    dialog.append(body);
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:10px";
    for (const [label, value] of [[t("取消"), "cancel"], [t("确认"), "confirm"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = "cursor:pointer;border:1px solid #8888;border-radius:6px;padding:6px 14px;background:transparent;color:inherit";
      if (value === "confirm") Object.assign(button.style, { background: "#b42318", color: "white" });
      button.onclick = () => dialog.close(value);
      actions.append(button);
    }
    dialog.append(actions);
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === "confirm");
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
