import { startPoll } from "./poll.js";
import { sshUiAnnounceAgentConnections } from "./store.js";
import { refreshConnections } from "./panel/connections.js";

// One snapshot supplies the pane, the pinned target and agent announcements.
export function startAgentConnectionPoll(api, conversationId, pinRevision, setTarget) {
  let initialized = false;
  return startPoll(async signal => {
    const revision = pinRevision.current;
    const result = await refreshConnections(api, { conversationId, includeSidebarPreference: true }, signal);
    if (!result || signal.aborted) return false;
    sshUiAnnounceAgentConnections(result.connections, initialized && result.autoRevealSidebar !== false);
    initialized = true;
    if (conversationId && revision === pinRevision.current) {
      setTarget(current => current?.conversationId === conversationId && current.connectionId === result.pinnedConnectionId
        ? current : { conversationId, connectionId: result.pinnedConnectionId });
    }
    return result.connections.length > 0;
  }, 2500, { idleMax: 5000 });
}
