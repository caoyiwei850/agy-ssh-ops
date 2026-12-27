import React, { useEffect, useState } from "react";

const panelStyle = `
.ops-wrap{padding:18px 20px;display:flex;flex-direction:column;gap:14px;min-height:0;overflow:auto;height:100%}
.ops-card{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:var(--panel);display:flex;flex-direction:column;gap:10px}
.ops-card h3{margin:0;font-size:15px;font-weight:600}
.ops-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid var(--line);border-radius:9px;font-size:13px}
.ops-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.ops-stat{border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.ops-stat small{display:block;color:var(--muted);font-size:12px}
.ops-stat strong{font-size:20px;font-weight:600}
.ops-sql{width:100%;min-height:76px;border:1px solid var(--line);border-radius:8px;padding:8px;background:var(--panel);color:inherit;font:13px/1.45 Menlo,monospace;resize:vertical}
.ops-pre{margin:0;padding:10px;border:1px solid var(--line);border-radius:8px;font:12px/1.45 Menlo,monospace;white-space:pre-wrap;overflow:auto;max-height:280px}
.ops-table{width:100%;border-collapse:collapse;font-size:12px}
.ops-table th,.ops-table td{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}
.ops-muted{color:var(--muted);font-size:13px}
.ops-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ops-bar select{border:1px solid var(--line);border-radius:8px;padding:5px 8px;background:var(--panel);color:inherit}
.ops-approval{margin-top:8px;border:1px solid var(--line);border-radius:10px;padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px}
`;

export function OpsPanels({ mode, ops, version }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [selectedDb, setSelectedDb] = useState("");
  const [sql, setSql] = useState("SELECT 1;");
  const [queryResult, setQueryResult] = useState(null);
  const [selectedLog, setSelectedLog] = useState(null);
  const [logText, setLogText] = useState("");

  async function load() {
    if (!ops) { setError("当前为离线只读模式"); return; }
    setError("");
    const op = mode === "overview" ? "overview"
      : mode === "database" ? "db.list"
      : mode === "tunnels" ? "tunnels.list"
      : mode === "logs" ? "logs.list"
      : "resources.list";
    const res = await ops({ op });
    if (!res?.ok) { setError("读取失败：" + (res?.error ?? "unknown")); return; }
    setData(res.value);
    if (mode === "database" && !selectedDb && res.value?.connections?.[0]?.connectionId) {
      setSelectedDb(res.value.connections[0].connectionId);
    }
  }

  useEffect(() => { setData(null); setQueryResult(null); setSelectedLog(null); setLogText(""); void load(); }, [mode]);

  async function runQuery() {
    if (!selectedDb) { setError("请先选择一个已连接的数据库会话"); return; }
    setError("");
    const res = await ops({ op: "db.query", dbConnectionId: selectedDb, sql });
    if (!res?.ok) { setError("查询失败：" + (res?.error ?? "unknown")); return; }
    setQueryResult(res.value);
  }

  async function stopTunnel(t) {
    const res = await ops({ op: "tunnels.stop", connectionId: t.connectionId, tunnelId: t.id });
    if (!res?.ok) setError("关闭隧道失败：" + (res?.error ?? "unknown"));
    else void load();
  }

  async function openLog(s) {
    setSelectedLog(s.sessionId);
    const res = await ops({ op: "logs.read", sessionId: s.sessionId });
    if (res?.ok) setLogText(res.value?.content ?? res.value?.text ?? JSON.stringify(res.value, null, 2));
    else setError("读取日志失败：" + (res?.error ?? "unknown"));
  }

  return (
    <div className="ops-wrap">
      <style>{panelStyle}</style>
      <div className="ops-bar" style={{ justifyContent: "space-between" }}>
        <strong style={{ fontSize: 15 }}>
          {mode === "overview" ? "资源与策略总览"
            : mode === "database" ? "数据库查询"
            : mode === "tunnels" ? "端口转发 / 隧道"
            : "会话日志"}
        </strong>
        <button type="button" onClick={load}>刷新</button>
      </div>
      {error && <p role="alert" className="ops-muted">{error}</p>}

      {mode === "overview" && data && (
        <div className="ops-card">
          <h3>运行概览 · v{version}</h3>
          <div className="ops-grid">
            <div className="ops-stat"><small>活跃 SSH 连接</small><strong>{data.activeConnections}</strong></div>
            <div className="ops-stat"><small>已保存服务器</small><strong>{data.profilesCount}</strong></div>
            <div className="ops-stat"><small>分组</small><strong>{data.groupsCount}</strong></div>
            <div className="ops-stat"><small>共享凭据（隔离）</small><strong>{data.credentialsCount}</strong></div>
            <div className="ops-stat"><small>数据库配置</small><strong>{data.dbProfilesCount}</strong></div>
            <div className="ops-stat"><small>会话日志</small><strong>{data.sessionLogsCount}</strong></div>
          </div>
          <p className="ops-muted">安全策略：原生工作台与 AI 共享同一后端服务和 SSH 连接池；凭据仅保存在本地加密存储中，危险操作需人工确认。</p>
        </div>
      )}

      {mode === "database" && data && (
        <>
          <div className="ops-card">
            <h3>只读查询</h3>
            <div className="ops-bar">
              <select value={selectedDb} onChange={(e) => setSelectedDb(e.target.value)} aria-label="选择数据库连接">
                <option value="">选择活跃数据库连接…</option>
                {(data.connections ?? []).map((c) => (
                  <option key={c.connectionId} value={c.connectionId}>{c.name ?? c.engine ?? c.connectionId}</option>
                ))}
              </select>
              <button type="button" onClick={runQuery}>执行查询</button>
            </div>
            <textarea className="ops-sql" value={sql} onChange={(e) => setSql(e.target.value)} aria-label="SQL 语句" />
            {!data.connections?.length && (
              <p className="ops-muted">当前没有活跃数据库连接（已保存 {data.profiles?.length ?? 0} 个数据库配置）。可通过 AI 工具 `db_connect` 建立连接后在此查看。</p>
            )}
          </div>
          {queryResult && (
            <div className="ops-card">
              <h3>查询结果</h3>
              {Array.isArray(queryResult.rows) && queryResult.rows.length > 0 ? (
                <table className="ops-table">
                  <thead><tr>{Object.keys(queryResult.rows[0]).map((k) => <th key={k}>{k}</th>)}</tr></thead>
                  <tbody>
                    {queryResult.rows.slice(0, 100).map((r, i) => (
                      <tr key={i}>{Object.values(r).map((v, j) => <td key={j}>{String(v ?? "")}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <pre className="ops-pre">{JSON.stringify(queryResult, null, 2)}</pre>
              )}
            </div>
          )}
        </>
      )}

      {mode === "tunnels" && data && (
        <div className="ops-card">
          <h3>活跃隧道（{data.tunnels?.length ?? 0}）</h3>
          {!data.tunnels?.length ? (
            <p className="ops-muted">当前没有运行中的端口转发或 SOCKS5 隧道。</p>
          ) : data.tunnels.map((t) => (
            <div className="ops-row" key={`${t.connectionId}:${t.id}`}>
              <span>{t.type ?? "tunnel"} · {t.bindAddr ?? "127.0.0.1"}:{t.bindPort} → {t.remoteHost}:{t.remotePort} ({t.host})</span>
              <button type="button" onClick={() => stopTunnel(t)}>关闭</button>
            </div>
          ))}
        </div>
      )}

      {mode === "logs" && data && (
        <div className="ops-card">
          <h3>最近会话日志（{data.sessions?.length ?? 0}）</h3>
          {!data.sessions?.length ? (
            <p className="ops-muted">暂无会话日志记录。</p>
          ) : data.sessions.slice(0, 30).map((s) => (
            <div className="ops-row" key={s.sessionId}>
              <span>{s.host ?? s.sessionId} · {s.startedAt ?? ""}</span>
              <button type="button" onClick={() => openLog(s)}>查看</button>
            </div>
          ))}
          {selectedLog && <pre className="ops-pre">{logText || "（空日志）"}</pre>}
        </div>
      )}
    </div>
  );
}

export function ApprovalStrip({ ops }) {
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!ops) return;
    let cancelled = false;
    const poll = async () => {
      const res = await ops({ op: "approvals.list" });
      if (!cancelled && res?.ok) setItems(res.value?.approvals ?? []);
    };
    void poll();
    const id = setInterval(poll, 3000);
    return () => { cancelled = true; clearInterval(id); };
  }, [ops]);

  if (!items.length) return null;
  const first = items[0];

  async function decide(allow) {
    await ops({ op: "approvals.resolve", requestId: first.requestId ?? first.id, allow });
    setItems((old) => old.slice(1));
  }

  return (
    <div className="ops-approval" role="region" aria-label="待审批操作">
      <span>有 {items.length} 条高危命令待人工确认</span>
      <div className="ops-bar">
        {!open ? (
          <button type="button" onClick={() => setOpen(true)}>查看</button>
        ) : (
          <>
            <code>{first.command ?? first.summary ?? "操作确认"}</code>
            <button type="button" onClick={() => decide(true)}>允许一次</button>
            <button type="button" onClick={() => decide(false)}>拒绝</button>
          </>
        )}
      </div>
    </div>
  );
}
