import { AsyncLocalStorage } from "node:async_hooks";
import { defineTool } from "../host/tool-registry.js";

const conversation = new AsyncLocalStorage();

export function toolConversationId(execution) {
  // The MCP bridge maps the hook's _conversation_id to agent.session.id.
  // Other host callers may supply it directly on the execution context.
  for (const id of [
    execution?.agent?.session?.id, execution?.conversationId, execution?._conversation_id,
    execution?.context?.conversationId, execution?.context?._conversation_id,
    execution?.extra?.conversationId, execution?.extra?._conversation_id
  ]) {
    if (typeof id === "string" && id.trim()) return id.trim();
  }
}

export function currentToolConversationId() {
  return conversation.getStore()?.id;
}

export function inToolCall() { return conversation.getStore() !== undefined; }

export function defineConversationTool(options) {
  return defineTool({
    ...options,
    execute(args, execution) {
      return conversation.run({ id: toolConversationId(execution) }, () => options.execute(args, execution));
    }
  });
}
