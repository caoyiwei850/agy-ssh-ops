/**
 * Controlled IPC adapter for formal native workbench operations beyond PTY/SFTP:
 * - Saved resources, groups, shared credential metadata (never secret values)
 * - Active SSH tunnels list & close
 * - Session logs list & read
 * - Database profile list, live connections, table list & read-only query
 * - Pending operator approvals (list & resolve)
 * - Exec safety policy overview
 */
import { z } from "zod";

const opsSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("overview") }),
  z.object({ op: z.literal("resources.list") }),
  z.object({ op: z.literal("tunnels.list") }),
  z.object({ op: z.literal("tunnels.stop"), connectionId: z.string().min(1), tunnelId: z.string().min(1) }),
  z.object({ op: z.literal("logs.list") }),
  z.object({ op: z.literal("logs.read"), sessionId: z.string().min(1), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(65536).optional() }),
  z.object({ op: z.literal("db.list") }),
  z.object({ op: z.literal("db.tables"), dbConnectionId: z.string().min(1) }),
  z.object({ op: z.literal("db.query"), dbConnectionId: z.string().min(1), sql: z.string().min(1).max(32768) }),
  z.object({ op: z.literal("approvals.list") }),
  z.object({ op: z.literal("approvals.resolve"), requestId: z.string().min(1), allow: z.boolean() })
]);

export function createOpsHandler(service) {
  const approvalGate = () => {
    try { return service.ctx?.approval ?? null; } catch { return null; }
  };

  async function handle(raw) {
    const parsed = opsSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: "invalid" };
    }
    const req = parsed.data;
    try {
      switch (req.op) {
        case "overview": {
          const [profiles, groups, creds, dbProfiles, logs, dbConns] = await Promise.all([
            service.profileList(),
            service.groupList(),
            service.credentialList(),
            service.dbProfileList(),
            service.sessionLogList(),
            service.dbListConnections({})
          ]);
          const gate = approvalGate();
          return {
            ok: true,
            value: {
              activeConnections: service.connections.size,
              profilesCount: profiles.ok ? (profiles.value?.profiles?.length ?? 0) : 0,
              groupsCount: groups.ok ? (groups.value?.groups?.length ?? 0) : 0,
              credentialsCount: creds.ok ? (creds.value?.credentials?.length ?? 0) : 0,
              dbProfilesCount: dbProfiles.ok ? (dbProfiles.value?.profiles?.length ?? 0) : 0,
              dbConnectionsCount: dbConns.ok ? (dbConns.value?.connections?.length ?? 0) : 0,
              sessionLogsCount: logs.ok ? (logs.value?.sessions?.length ?? 0) : 0,
              pendingApprovals: gate?.listPending ? gate.listPending() : []
            }
          };
        }
        case "resources.list": {
          const [profiles, groups, creds] = await Promise.all([
            service.profileList(),
            service.groupList(),
            service.credentialList()
          ]);
          return {
            ok: true,
            value: {
              profiles: profiles.ok ? (profiles.value?.profiles ?? []) : [],
              groups: groups.ok ? (groups.value?.groups ?? []) : [],
              credentials: creds.ok ? (creds.value?.credentials ?? []) : []
            }
          };
        }
        case "tunnels.list": {
          const items = [];
          for (const conn of service.connections.values()) {
            const res = await service.tunnelList({ connectionId: conn.id });
            if (res.ok && Array.isArray(res.value?.tunnels)) {
              for (const t of res.value.tunnels) {
                items.push({ ...t, connectionId: conn.id, host: conn.host, username: conn.username });
              }
            }
          }
          return { ok: true, value: { tunnels: items } };
        }
        case "tunnels.stop": {
          const res = await service.tunnelStop({ connectionId: req.connectionId, tunnelId: req.tunnelId });
          return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error?.code ?? "failed" };
        }
        case "logs.list": {
          const res = await service.sessionLogList();
          return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error?.code ?? "failed" };
        }
        case "logs.read": {
          const res = await service.sessionLogRead({
            sessionId: req.sessionId,
            offset: req.offset ?? 0,
            limit: req.limit ?? 16384
          });
          return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error?.code ?? "failed" };
        }
        case "db.list": {
          const [profiles, conns] = await Promise.all([
            service.dbProfileList(),
            service.dbListConnections({})
          ]);
          return {
            ok: true,
            value: {
              profiles: profiles.ok ? (profiles.value?.profiles ?? []) : [],
              connections: conns.ok ? (conns.value?.connections ?? []) : []
            }
          };
        }
        case "db.tables": {
          const res = await service.dbListTables({ connectionId: req.dbConnectionId });
          return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error?.code ?? "failed" };
        }
        case "db.query": {
          const res = await service.dbQuery({ connectionId: req.dbConnectionId, sql: req.sql });
          return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error?.code ?? "failed" };
        }
        case "approvals.list": {
          const gate = approvalGate();
          return { ok: true, value: { approvals: gate?.listPending ? gate.listPending() : [] } };
        }
        case "approvals.resolve": {
          const gate = approvalGate();
          if (!gate?.resolve) return { ok: false, error: "unavailable" };
          const ok = gate.resolve(req.requestId, req.allow ? "allow_once" : "deny");
          return ok ? { ok: true, value: { resolved: true } } : { ok: false, error: "not-found" };
        }
      }
    } catch (error) {
      return { ok: false, error: error?.code ?? "failed" };
    }
  }

  return { handle };
}
