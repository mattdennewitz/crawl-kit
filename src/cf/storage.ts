import type { R2LikeBucket } from "./types.js";

export type GzipBucket = R2LikeBucket;

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

export async function gzipString(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decompresses a gzip stream or buffer into a UTF-8 string while enforcing a byte limit.
 */
export async function gunzipToString(
  data: ArrayBuffer | Uint8Array | ReadableStream,
  maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES
): Promise<string> {
  if (Number.isNaN(maxDecompressedBytes) || maxDecompressedBytes < 0) {
    throw new Error("maxDecompressedBytes must be a non-negative number");
  }
  const input =
    data instanceof ReadableStream
      ? data
      : data instanceof Uint8Array
        ? new Blob([new Uint8Array(data)]).stream()
        : new Blob([data]).stream();
  const stream = input.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxDecompressedBytes) {
        await reader
          .cancel("Decompressed gzip payload exceeds maxDecompressedBytes")
          .catch(() => {});
        throw new Error(`Decompressed gzip payload exceeds limit of ${maxDecompressedBytes} bytes`);
      }
      parts.push(decoder.decode(chunk, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

export async function putGzippedText(
  bucket: GzipBucket,
  key: string,
  text: string,
  contentType = "text/plain; charset=utf-8"
): Promise<void> {
  const gz = await gzipString(text);
  await bucket.put(key, gz, {
    httpMetadata: {
      contentType,
      contentEncoding: "gzip",
    },
  });
}

/**
 * Reads an object from R2 and transparently decompresses gzip payloads by checking
 * magic bytes (0x1f 0x8b), handling both local Miniflare and production R2 behavior.
 */
export async function getGzippedText(
  bucket: GzipBucket,
  key: string,
  maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES
): Promise<string | null> {
  if (Number.isNaN(maxDecompressedBytes) || maxDecompressedBytes < 0) {
    throw new Error("maxDecompressedBytes must be a non-negative number");
  }
  const obj = await bucket.get(key);
  if (!obj) return null;
  const buf = await obj.arrayBuffer();
  const view = new Uint8Array(buf);
  if (view.length >= 2 && view[0] === 0x1f && view[1] === 0x8b) {
    return gunzipToString(buf, maxDecompressedBytes);
  }
  if (view.byteLength > maxDecompressedBytes) {
    throw new Error(`Decompressed payload exceeds limit of ${maxDecompressedBytes} bytes`);
  }
  return new TextDecoder().decode(view);
}
