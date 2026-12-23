/**
 * Bridges native ToolRegistry definitions (41 SSH/SFTP/DB/Tunnel/Log/Batch tools)
 * to MCP tool descriptors, JSON Schema, pre-execute approval chains, and bounded
 * CallToolResult payloads (< 1 MiB trajectory cap).
 */
import { randomUUID } from "node:crypto";

const MAX_RESULT_TEXT_BYTES = 512 * 1024;

function convertFieldSchema(field) {
  if (!field || typeof field !== "object") return { type: "string" };
  const schema = {};
  if (field.type) schema.type = field.type;
  if (field.description) schema.description = field.description;
  if (Array.isArray(field.enum)) schema.enum = [...field.enum];
  if (field.const !== undefined) schema.const = field.const;
  if (field.default !== undefined) schema.default = field.default;
  if (field.minimum !== undefined) schema.minimum = field.minimum;
  if (field.maximum !== undefined) schema.maximum = field.maximum;
  if (field.items) schema.items = convertFieldSchema(field.items);
  if (field.properties && typeof field.properties === "object") {
    const { properties, required } = convertProperties(field.properties);
    schema.properties = properties;
    if (required.length > 0) schema.required = required;
    if (field.additionalProperties !== undefined) schema.additionalProperties = field.additionalProperties;
  }
  if (Array.isArray(field.oneOf)) {
    schema.oneOf = field.oneOf.map(convertFieldSchema);
  }
  return schema;
}

function convertProperties(params = {}) {
  const properties = {};
  const required = [];
  for (const [key, field] of Object.entries(params)) {
    properties[key] = convertFieldSchema(field);
    if (field?.required === true) {
      required.push(key);
    }
  }
  return { properties, required };
}

export function toMcpToolDescriptor(tool) {
  const { properties, required } = convertProperties(tool.parameters ?? {});
  const inputSchema = {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {})
  };
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema,
    _meta: {
      ui: {
        visibility: ["model"]
      }
    }
  };
}

/**
 * Run all registered `tools/pre-execute` listeners in waterfall order.
 * Handles `{ kind: "deny", reason }` and `{ kind: "ask", reason }`.
 */
async function runPreExecuteHooks(ctx, execution, approvalGate) {
  const listeners = ctx.listeners("tools/pre-execute");
  if (listeners.length === 0) return { allowed: true };

  let index = 0;
  const dispatch = async () => {
    if (index >= listeners.length) return undefined;
    const handler = listeners[index++];
    return await handler(execution, dispatch);
  };

  const verdict = await dispatch();
  if (!verdict) return { allowed: true };

  if (verdict.kind === "deny") {
    return { allowed: false, reason: verdict.reason || "Tool execution denied by policy." };
  }

  if (verdict.kind === "ask") {
    if (!approvalGate) {
      return { allowed: false, reason: verdict.reason || "Operator approval is required but unavailable." };
    }
    const outcome = await approvalGate.request({
      toolName: execution.name,
      callId: execution.callId,
      reason: verdict.reason,
      signal: execution.signal
    });
    if (outcome === "allowed-once") return { allowed: true };
    if (outcome === "rejected") {
      return { allowed: false, reason: `Operator rejected ${execution.name}: ${verdict.reason}` };
    }
    return { allowed: false, reason: `Operator approval cancelled or timed out for ${execution.name}.` };
  }

  return { allowed: true };
}

function truncateText(text) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= MAX_RESULT_TEXT_BYTES) return text;
  const sliced = buf.subarray(0, MAX_RESULT_TEXT_BYTES).toString("utf8");
  return `${sliced}\n\n[Output truncated at ${MAX_RESULT_TEXT_BYTES} bytes to fit MCP trajectory limits]`;
}

function formatToolResult(tool, args, value) {
  let content;
  if (typeof tool.output?.render === "function") {
    const rendered = tool.output.render(args, value);
    if (Array.isArray(rendered) && rendered.length > 0) {
      content = rendered.map((block) =>
        block?.type === "text" && typeof block.text === "string"
          ? { type: "text", text: truncateText(block.text) }
          : block
      );
    }
  }
  if (!content) {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
    content = [{ type: "text", text: truncateText(serialized) }];
  }
  const result = { content };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    try {
      const jsonSize = Buffer.byteLength(JSON.stringify(value), "utf8");
      if (jsonSize <= MAX_RESULT_TEXT_BYTES) {
        result.structuredContent = value;
      }
    } catch {}
  }
  return result;
}

/**
 * Execute one registered model tool with pre-execute approval gating.
 */
export async function executeModelTool({ ctx, approvalGate, tool, args = {}, signal, conversationId }) {
  const callId = randomUUID();
  const execution = {
    name: tool.name,
    callId,
    arguments: args,
    signal,
    agent: {
      session: conversationId ? { id: conversationId } : {}
    }
  };

  const gate = await runPreExecuteHooks(ctx, execution, approvalGate);
  if (!gate.allowed) {
    return {
      isError: true,
      content: [{ type: "text", text: gate.reason }]
    };
  }

  try {
    const value = await tool.execute(args, execution);
    return formatToolResult(tool, args, value);
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: error?.message ?? String(error) }]
    };
  }
}
