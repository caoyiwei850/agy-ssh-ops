import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { decodeBase64Bytes, encodeBase64Bytes } from "../api.js";

// Only chunks are replayable. Never retry an ambiguous final rename.
async function sendChunk(call, args, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await call(args); }
    catch (error) {
      if (attempt >= 2 || (error.code && !["transfer-busy", "ETIMEDOUT", "ECONNRESET", -32001].includes(error.code))) throw error;
      await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
}

export async function transferFile(api, { connectionId, path, file, overwrite, destination, onProgress, signal }) {
  const call = args => api.call("browserTransfer", args);
  signal?.throwIfAborted();
  const { id, size, chunkSize } = await call(file
    ? { action: "upload", connectionId, path, overwrite, size: file.size }
    : { action: "download", connectionId, path });
  const hash = sha256.create();
  const parts = [];
  let writer;
  try {
    signal?.throwIfAborted();
    if (destination) writer = await destination.createWritable();
    onProgress?.(0, size);
    for (let offset = 0; offset < size;) {
      signal?.throwIfAborted();
      const end = Math.min(offset + chunkSize, size);
      const request = { action: "chunk", id, offset };
      let bytes;
      if (file) {
        bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        request.data = encodeBase64Bytes(bytes);
      }
      const reply = await sendChunk(call, request, signal);
      signal?.throwIfAborted();
      if (!file) bytes = decodeBase64Bytes(reply.data);
      if (reply.offset !== end || bytes.length !== end - offset) throw new Error("Invalid transfer response");
      hash.update(bytes);
      if (writer) await writer.write(bytes);
      else if (!file) parts.push(new Blob([bytes]));
      offset = end;
      onProgress?.(offset, size);
    }
    signal?.throwIfAborted();
    const result = await call({ action: "finish", id, digest: bytesToHex(hash.digest()) });
    if (file) return result;
    signal?.throwIfAborted();
    if (writer) await writer.close();
    else return new Blob(parts, { type: "application/octet-stream" });
  } catch (error) {
    await Promise.allSettled([call({ action: "cancel", id }), writer?.abort()]);
    throw error;
  }
}
