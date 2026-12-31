import { randomUUID } from "node:crypto";
import { auditSql, isSingleStatement, needsWriteConfirmation } from "../db-safety.js";
import { failResult } from "../envelope.js";
import { toCsv, toJson } from "../db-drivers.js";
import { DB_AUDIT_DEFAULT_DAYS, DB_AUDIT_MAX_ENTRIES } from "./shared.js";
import { currentToolConversationId, inToolCall } from "../tools/conversation.js";

const redisReads = new Set("GET MGET EXISTS TYPE TTL PTTL STRLEN GETRANGE HGET HMGET HGETALL HEXISTS HKEYS HLEN HVALS LLEN LRANGE LINDEX SCARD SMEMBERS SISMEMBER ZCARD ZRANGE ZSCORE SCAN HSCAN SSCAN ZSCAN DBSIZE PING INFO".split(" "));
const mongoReads = new Set(["find", "findOne", "countDocuments"]);
const mongoActions = new Set([...mongoReads, "insertOne", "updateOne", "deleteOne"]);
const redisActions = new Set([...redisReads, ..."SET MSET DEL HSET HDEL EXPIRE INCR DECR LPUSH RPUSH SADD ZADD FLUSHALL FLUSHDB".split(" ")]);
function commandLabel(record, request) {
  if (record?.type === "redis") {
    const verb = request.command?.toUpperCase();
    return redisActions.has(verb) ? verb : "Redis";
  }
  return mongoActions.has(request.operation) ? request.operation : "MongoDB";
}

const writes = new Set(["execute", "dbTxBegin", "dbTxExecute", "dbTxCommit"]);

function isWrite(action, record, request) {
  if (action !== "run") return writes.has(action);
  if (record?.type === "redis") return !redisReads.has(request.command?.toUpperCase());
  return !mongoReads.has(request.operation);
}

// Automatic cleanup must use the original transaction's context, even if
// another chat happens to be the first caller to observe the expiry.
function rollbackExpired(service, tx) {
  const ops = service.dbOps;
  if (tx.finishing || !ops.dbTransactions.has(tx.txId)) return;
  const request = { txId: tx.txId, signal: AbortSignal.timeout(ops.dl("end")) };
  return monitorDb(service, "dbTxRollback", request, () => ops.dbTxRollback(request),
    tx.auditContext ?? { source: "UI", conversation: "" });
}

export function expireGrant(service, record) {
  if (record?.expiresAt == null || record.expiresAt > Date.now()) return;
  clearTimeout(record.grantTimer);
  record.readOnly = true;
  record.expiresAt = undefined;
  for (const tx of service.dbOps.dbTransactions.values()) {
    if (tx.dbId === record.id) void rollbackExpired(service, tx);
  }
}

export function checkDbBinding(service, conversation, action, record) {
  if (!inToolCall() || !service.dbBindings?.size) return;
  // Never guess from the most recently focused window. The call may come
  // from a background chat. Missing context must not bypass an active pin.
  if (!conversation) return failResult("db-bound", "Missing conversation ID while database bindings are active.");
  const boundId = service.dbBindings.get(conversation);
  if (boundId && action !== "list" && record?.id !== boundId) {
    return failResult("db-bound", "This chat is bound to " + boundId + ". Ask the operator to change the binding if disconnected.");
  }
}

function authorize(action, record, request, writing, source) {
  if (!writing) return;
  if (record.readOnly) return failResult("db-read-only", "Read-only connection. Only the operator can enable writes in the database panel.");
  if (record.once && action === "execute" && !isSingleStatement(request.sql)) {
    return failResult("db-once-batch", "One write requires a single SQL statement.");
  }
  if (record.once && action.startsWith("dbTx")) {
    return failResult("db-once-tx", "One write does not cover a transaction. Select a timed grant.");
  }
  if ((action === "execute" || action === "dbTxExecute") && needsWriteConfirmation(request.sql)
    && !(source === "UI" && action === "execute" && request.confirmed === true)) {
    return failResult("db-confirm", "Potential bulk write. Operator confirmation in the SQL editor required. Do not retry.");
  }
  // Reserve the grant synchronously, before the driver can yield to another call.
  if (record.once) {
    record.once = false;
    record.grantWatchers?.forEach(wake => wake());
    record.readOnly = true;
  }
}

export async function monitorDb(service, action, request, invoke, automatic) {
  const ops = service.dbOps;
  const conversation = automatic?.conversation ?? currentToolConversationId() ?? request.conversationId ?? "";
  const boundId = service.dbBindings?.get(conversation);
  const id = action === "unbind" ? boundId : action.startsWith("dbTx") && action !== "dbTxBegin"
    ? ops.dbTransactions?.get(request.txId)?.dbId : request.dbConnectionId;
  let record = ops.dbConnections?.get(id);
  const source = automatic?.source ?? (inToolCall() ? "AI" : "UI");
  const at = Date.now();
  expireGrant(service, record);
  const writing = record && isWrite(action, record, request);
  if (writing) record.busyWrites = (record.busyWrites ?? 0) + 1;
  let result;
  try {
    result = (!automatic ? checkDbBinding(service, conversation, action, record) : undefined)
      ?? authorize(action, record, request, writing, source) ?? await invoke();
    if (action === "connect" && result.ok) record = ops.dbConnections?.get(result.value.dbConnectionId);
    if (action === "dbTxBegin" && result.ok) {
      const tx = ops.dbTransactions.get(result.value.txId);
      if (tx) {
        tx.auditContext = { source, conversation };
        tx.onIdle = () => rollbackExpired(service, tx);
        // A slow BEGIN may finish after the grant timer has already fired.
        expireGrant(service, record);
        if (record.readOnly || !ops.dbConnections.has(id)) {
          await rollbackExpired(service, tx);
          result = failResult("db-read-only", "Write access expired while starting the transaction.");
        }
      }
    }
    return result;
  } finally {
    if (writing) record.busyWrites--;
    const now = Date.now();
    if (record && result?.error?.code !== "db-bound") {
      // lastUsedAt is a numeric driver timestamp for the idle liveness ping.
      record.lastActivityAt = new Date(now).toISOString();
      if (conversation) (record.activity ??= new Map()).set(conversation, record.lastActivityAt);
    }
    if (service.auditStore) {
      const config = record?.config ?? request;
      const error = result?.ok ? "" : result?.error?.code ?? "db-error";
      const value = result?.value;
      try {
        await service.auditStore.add({
          environment: record?.environment ?? request.environment ?? "none",
          transaction: request.txId ?? value?.txId ?? "",
          ...(automatic ? { automatic: true } : {}),
          at, duration: now - at, source, conversation,
          connection: record?.id ?? id ?? "",
          target: [record?.type ?? request.type, config.host, config.port, config.database, config.username, config.sshConnectionId].filter(Boolean).join(" · ").slice(0, 512),
          action: action === "mode" ? (request.readOnly ? "readOnly" : "readWrite/" + (request.duration ?? "session")) : action,
          sql: action === "run" ? commandLabel(record, request) : auditSql(request.sql),
          status: value?.quarantined ? "quarantined" : !error ? "ok" :
            ["db-bound", "db-once-batch", "db-confirm", "db-once-tx", "db-read-only", "unsafe-sql", "readonly-sql"].includes(error) ? "blocked" : "failed",
          rows: value?.affectedRows ?? value?.rowCount ?? (typeof value?.rows === "number" ? value.rows : null), error
        });
      } catch {
        // Never turn an already committed change into a retryable failure.
        console.warn("[ssh-ops] Database audit event could not be stored");
      }
    }
  }
}

const exportColumns = ["at", "source", "conversation", "environment", "target", "connection",
  "action", "sql", "transaction", "automatic", "status", "rows", "duration", "error"];

function exportAudit(entries, format) {
  const rows = entries.map(entry => {
    const row = { ...entry, at: new Date(entry.at).toISOString() };
    if (format === "csv") {
      for (const field of exportColumns) {
        const value = row[field];
        if (typeof value === "string" && /^\s*[=+@-]/.test(value)) row[field] = "'" + value;
      }
    }
    return row;
  });
  return format === "csv" ? toCsv(exportColumns, rows) : toJson(exportColumns, rows);
}

export class DbAudit {
  constructor(domain) {
    this.events = domain.table("events");
    this.settings = domain.table("settings");
    this.days = this.settings.get("retention")?.days ?? DB_AUDIT_DEFAULT_DAYS;
    this.pending = Promise.resolve();
    const sweep = () => this.list().catch(() => console.warn("[ssh-ops] Database audit cleanup failed"));
    sweep();
    this.timer = setInterval(sweep, 3600000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); return this.pending; }

  enqueue(task) {
    const result = this.pending.then(task);
    this.pending = result.catch(() => {});
    return result;
  }

  async trim() {
    const cutoff = Date.now() - this.days * 86400000;
    const entries = [...this.events.entries()].reverse().sort((a, b) => b[1].at - a[1].at);
    while (entries.length > DB_AUDIT_MAX_ENTRIES || entries.at(-1)?.[1].at < cutoff) {
      await this.events.delete(entries.pop()[0]);
    }
    return entries.map(([eventId, event]) => ({ ...event, eventId }));
  }

  add(event) {
    return this.enqueue(async () => {
      await this.events.put(randomUUID(), event);
      await this.trim();
    });
  }

  list(days, { conversationId, dbConnectionId, source, date, format } = {}) {
    return this.enqueue(async () => {
      if (days !== undefined) {
        await this.settings.put("retention", { days });
        this.days = days;
      }
      const entries = (await this.trim()).filter(e =>
        (!conversationId || e.conversation === conversationId) &&
        (!dbConnectionId || e.connection === dbConnectionId) &&
        (!source || e.source === source) &&
        (!date || new Date(e.at).toDateString() === new Date(date + "T00:00:00").toDateString()));
      return { days: this.days, entries, ...(format ? { content: exportAudit(entries, format) } : {}) };
    });
  }
}
