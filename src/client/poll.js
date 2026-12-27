// Schedule after completion so a slow MCP call never overlaps its next tick.
// Returning false means idle. Approval and terminal latency stay independent.
export function startPoll(task, interval, { idleMax = interval, hiddenMs = 30000 } = {}) {
  const page = globalThis.document;
  const controller = new AbortController();
  const { signal } = controller;
  let delay = interval;
  let running = false;
  let timer;
  const schedule = () => {
    timer = setTimeout(run, page?.hidden ? hiddenMs : delay);
  };
  const run = async () => {
    if (running || signal.aborted) return;
    running = true;
    try {
      delay = await task(signal) === false ? Math.min(delay * 2, idleMax) : interval;
    } catch {
      // A transient RPC failure must not stop the loop.
      delay = Math.min(delay * 2, idleMax);
    } finally {
      running = false;
      if (!signal.aborted) schedule();
    }
  };
  const visibility = () => {
    clearTimeout(timer);
    if (running) return;
    delay = interval;
    if (page.hidden) schedule();
    else void run();
  };
  page?.addEventListener("visibilitychange", visibility);
  void run();
  return () => {
    controller.abort();
    clearTimeout(timer);
    page?.removeEventListener("visibilitychange", visibility);
  };
}
