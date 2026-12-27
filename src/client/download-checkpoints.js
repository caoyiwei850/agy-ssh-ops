// Keep cleanup available for data left by the old browser gateway.
const DIRECTORY = "dsh-ssh-ops-downloads-v1";

async function rootDirectory() {
  if (!globalThis.navigator?.storage?.getDirectory || !globalThis.navigator?.locks?.request) throw new Error("Persistent downloads are unavailable in this browser");
  return (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });
}

export async function listDownloadCheckpoints(identity, { all = false } = {}) {
  if (!all && !identity) return [];
  const root = await rootDirectory();
  const result = [];
  for await (const [id, entry] of root.entries()) {
    if (entry.kind !== "directory" || !/^[0-9a-f-]{36}$/i.test(id)) continue;
    try {
      const directory = /** @type {FileSystemDirectoryHandle} */ (entry);
      const meta = JSON.parse(await (await (await directory.getFileHandle("meta.json")).getFile()).text());
      if (typeof meta.identity !== "string" || (!all && meta.identity !== identity) || typeof meta.path !== "string" || !/^[0-9a-f]{64}$/.test(meta.digest) || !Number.isSafeInteger(meta.total) || meta.total < 0) continue;
      const data = await (await directory.getFileHandle("data")).getFile();
      if (data.size <= meta.total) result.push({ id, ...meta, offset: data.size });
    } catch { /* Incomplete metadata stays untouched for manual cleanup. */ }
  }
  return result;
}

export async function deleteDownloadCheckpoint(id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid checkpoint ID");
  const root = await rootDirectory();
  await root.removeEntry(id, { recursive: true });
}

export async function withDownloadLock(id, work) {
  return navigator.locks.request(`dsh-download-${id}`, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("This download is already active in another window");
    return work();
  });
}
