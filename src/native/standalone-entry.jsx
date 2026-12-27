import React from "react";
import { createRoot } from "react-dom/client";
import { Deck } from "./terminals.jsx";

const TOKEN = decodeURIComponent(location.hash.replace(/^#/, "")) || sessionStorage.getItem("ssh_ops_token") || "";
if (TOKEN) {
  sessionStorage.setItem("ssh_ops_token", TOKEN);
  history.replaceState(null, "", location.pathname);
}

async function rpc(msg) {
  const res = await fetch("/api/ops", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-SSH-Ops-Token": TOKEN
    },
    body: JSON.stringify(msg)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

function createBridge() {
  const channels = new Map();
  const closing = [];
  const bridge = {
    channels,
    closing,
    async open(row) {
      const reply = await rpc({ key: row.key, action: "terminal" });
      if (reply?.token) {
        bridge.add?.({ key: row.key, name: row.name, token: reply.token });
        return "ok";
      }
      return reply?.error ?? "failed";
    },
    async files(row) {
      if (bridge.focusFiles?.(row.key)) return "ok";
      const reply = await rpc({ key: row.key, action: "files" });
      if (!reply?.token) return reply?.error ?? "failed";
      bridge.add?.({ token: reply.token, key: row.key, name: row.name, files: true });
      return "ok";
    },
    async file(token, request) {
      return await rpc({ action: "file", token, request });
    }
  };

  const send = async (msg) => {
    const reply = await rpc(msg);
    return reply?.ok ? "ok" : (reply?.error ?? "failed");
  };
  send.terminal = bridge;
  send.ops = (request) => rpc({ action: "ops", request });

  let stopped = false;
  let ioTimer;
  const pollIo = async () => {
    if (stopped) return;
    const batch = [...closing.splice(0), ...[...channels.values()].map((c) => c.next()).filter(Boolean)];
    if (batch.length > 0) {
      await Promise.all(batch.map(async (m) => {
        try {
          const reply = await rpc(m);
          if (m.action === "io") channels.get(m.token)?.receive(reply);
        } catch {
          if (m.action === "io") channels.get(m.token)?.receive({ error: "failed" });
        }
      }));
    }
    ioTimer = setTimeout(pollIo, batch.length ? 40 : 180);
  };
  void pollIo();

  return { send, stop: () => { stopped = true; clearTimeout(ioTimer); } };
}

function App() {
  const [rows, setRows] = React.useState([]);
  const [offline, setOffline] = React.useState(false);
  const apiRef = React.useRef(null);
  if (!apiRef.current) apiRef.current = createBridge();

  React.useEffect(() => {
    const api = apiRef.current;
    let alive = true;
    let timer;
    const sync = async () => {
      try {
        const reply = await rpc("list");
        if (!alive) return;
        if (Array.isArray(reply?.rows)) {
          setRows(reply.rows);
          setOffline(false);
        } else {
          setOffline(true);
        }
      } catch {
        if (alive) setOffline(true);
      }
      if (alive) timer = setTimeout(sync, 1200);
    };
    void sync();
    return () => {
      alive = false;
      clearTimeout(timer);
      api.stop();
    };
  }, []);

  return <Deck send={apiRef.current.send} rows={rows} offline={offline} close={() => window.close()} />;
}

const host = document.getElementById("root");
if (host) {
  const root = createRoot(host);
  root.render(<App />);
}
