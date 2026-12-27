/**
 * Mirror the host's connection list and its current binding. The active
 * connection is host state, not a client guess: it is what the agent's
 * connection-less tool calls target, and a page reload must not invent a value
 * for it. The badge reads this field, so it always reports the host's truth.
 */
import { t } from "../../i18n/core.js";
import { getSshUiSnapshot, sshUiSetActiveConnection, sshUiSetConnections, sshUiSetError } from "../store.js";

// A manual refresh after a mutation supersedes any older poll.
const latest = new WeakMap();

export async function refreshConnections(api, request = {}, signal) {
  const token = {};
  latest.set(api, token);
  try {
    const result = await api.list(request);
    if (signal?.aborted || latest.get(api) !== token) return;
    const current = getSshUiSnapshot();
    if (!current.connectionsLoaded || JSON.stringify(current.connections) !== JSON.stringify(result.connections)) {
      sshUiSetConnections(result.connections);
    }
    // A conversation pin overrides activeConnectionId only within its conversation.
    const active = result.pinnedConnectionId ? result.globalActiveConnectionId : result.activeConnectionId;
    if (active !== undefined && active !== current.activeConnectionId) sshUiSetActiveConnection(active);
    return result;
  } catch (error) {
    if (signal?.aborted || latest.get(api) !== token) return;
    sshUiSetError(t(`无法刷新 SSH 连接列表：${error?.message ?? String(error)}`));
  }
}
