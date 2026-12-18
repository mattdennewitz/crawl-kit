import type { QueueLike } from "./types.js";

export async function sendQueueBatch<T>(
  queue: QueueLike<T>,
  payloads: T[],
  chunkSize = 100
): Promise<void> {
  if (payloads.length === 0) return;
  const safeChunkSize = Number.isFinite(chunkSize)
    ? Math.min(100, Math.max(1, Math.floor(chunkSize)))
    : 100;
  if (typeof queue.sendBatch === "function") {
    for (let i = 0; i < payloads.length; i += safeChunkSize) {
      await queue.sendBatch(payloads.slice(i, i + safeChunkSize).map((body) => ({ body })));
    }
    return;
  }
  for (const body of payloads) {
    await queue.send(body);
  }
}
