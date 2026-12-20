import { decodeResponseBytes } from "./charset.js";
import { extractCapturedResponseHeaders } from "./waf.js";

const MAX_DEFAULT_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function parseIpv6Hextets(host: string): number[] | null {
  let addr = host;
  // Convert trailing embedded IPv4 dotted-quad (e.g. ::ffff:127.0.0.1) into two hex groups.
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = addr.slice(lastColon + 1);
    const m = ipv4Part.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    addr = `${addr.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const h = parseIpv6Hextets(host);
  if (!h) return true; // fail closed on malformed IPv6 literal
  const h0 = h[0] as number;
  const h1 = h[1] as number;
  const h2 = h[2] as number;
  const h3 = h[3] as number;

  if (h0 === 0) return true; // ::/16 (includes ::, ::1, IPv4-compatible ::/96, IPv4-mapped ::ffff:0:0/96)
  if (h0 === 0x0064 && h1 === 0xff9b) return true; // NAT64 (64:ff9b::/96, 64:ff9b:1::/48)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // Discard-Only 100::/64
  if (h0 === 0x2001 && h1 === 0x0000) return true; // Teredo 2001::/32
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0x0000) return true; // Benchmarking 2001:2::/48
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // Documentation 2001:db8::/32
  if (h0 === 0x2002) return true; // 6to4 2002::/16
  if ((h0 & 0xfe00) === 0xfc00) return true; // Unique Local fc00::/7
  if ((h0 & 0xffc0) === 0xfe80) return true; // Link-Local fe80::/10
  if ((h0 & 0xffc0) === 0xfec0) return true; // Deprecated Site-Local fec0::/10
  if ((h0 & 0xff00) === 0xff00) return true; // Multicast ff00::/8

  return false;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

  if (!host) return true;

  // IPv6 literal check (must run before single-label dot check)
  if (host.includes(":")) {
    return isPrivateOrReservedIpv6(host);
  }

  // Block single-label internal hostnames (e.g. localhost, metadata, redis)
  if (!host.includes(".")) {
    return true;
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 10 || a === 127 || a === 0 || a >= 224) return true;
    if (a === 169 && b === 254) return true; // cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking (198.18.0.0/15)
    if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments (192.0.0.0/24)
  }

  return false;
}

/**
 * Validates that an outbound crawl URL uses HTTP(S) and does not point to
 * loopback, private RFC1918, CGNAT, or cloud metadata addresses.
 */
export function assertSafeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error(`Blocked private or local hostname: ${parsed.hostname}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL with embedded credentials");
  }
  return parsed;
}

export interface FetchTextOptions {
  headers?: Record<string, string>;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  userAgent?: string;
  decompressGzip?: boolean;
}

export interface FetchTextResult {
  status: number;
  finalUrl: string;
  etag: string | null;
  lastModified: string | null;
  contentType: string;
  body: string;
  notModified: boolean;
  responseHeaders?: Record<string, string>;
}

const SENSITIVE_REDIRECT_HEADERS = ["authorization", "cookie"];

export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  timeoutMs: number
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  let onAbort: (() => void) | undefined;

  const abortPromise = new Promise<never>((_, reject) => {
    const rejectAbort = () => reject(new Error(`Request timed out after ${timeoutMs}ms`));
    if (signal.aborted) {
      rejectAbort();
      return;
    }
    onAbort = rejectAbort;
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  abortPromise.catch(() => {});

  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) {
        completed = true;
        break;
      }
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
      }
      chunks.push(value);
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
  }

  const singleChunk = chunks.length === 1 ? chunks[0] : undefined;
  if (
    singleChunk &&
    singleChunk.byteOffset === 0 &&
    singleChunk.byteLength === singleChunk.buffer.byteLength &&
    singleChunk.buffer instanceof ArrayBuffer
  ) {
    return singleChunk as Uint8Array<ArrayBuffer>;
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Streams an HTTP response up to `maxBytes` (default 2 MiB) to prevent unbounded
 * Worker memory buffering while validating every redirect target against SSRF rules.
 */
export async function fetchTextCapped(
  rawUrl: string,
  options: FetchTextOptions = {}
): Promise<FetchTextResult> {
  const maxBytes = options.maxBytes ?? MAX_DEFAULT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? 5;
  const userAgent = options.userAgent ?? "crawl-kit/0.1";

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes: ${maxBytes}`);
  }
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new Error(`Invalid maxRedirects: ${maxRedirects}`);
  }

  let currentParsed = assertSafeUrl(rawUrl);
  let currentUrl = currentParsed.toString();
  let redirects = 0;
  const deadlineMs = Date.now() + timeoutMs;

  const headerMap = new Map<string, { name: string; value: string }>([
    ["user-agent", { name: "User-Agent", value: userAgent }],
    [
      "accept",
      {
        name: "Accept",
        value:
          "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/html, */*;q=0.8",
      },
    ],
  ]);
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      headerMap.set(key.toLowerCase(), { name: key, value });
    }
  }

  while (true) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    const outgoingHeaders: Record<string, string> = {};
    for (const entry of headerMap.values()) {
      outgoingHeaders[entry.name] = entry.value;
    }

    try {
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: outgoingHeaders,
      });

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`Redirect (${res.status}) missing Location header`);
        }
        if (++redirects > maxRedirects) {
          throw new Error(`Exceeded max redirects (${maxRedirects})`);
        }
        let resolvedLocation: string;
        try {
          resolvedLocation = new URL(location, currentUrl).toString();
        } catch {
          throw new Error(`Invalid URL: redirect target "${location}"`);
        }
        const nextParsed = assertSafeUrl(resolvedLocation);
        const nextUrl = nextParsed.toString();
        if (nextParsed.origin !== currentParsed.origin) {
          for (const headerName of SENSITIVE_REDIRECT_HEADERS) {
            headerMap.delete(headerName);
          }
        }
        currentParsed = nextParsed;
        currentUrl = nextUrl;
        continue;
      }

      const etag = res.headers.get("etag");
      const lastModified = res.headers.get("last-modified");
      const contentType = res.headers.get("content-type") ?? "";
      const responseHeaders = extractCapturedResponseHeaders(res.headers);

      if (res.status === 304) {
        await res.body?.cancel().catch(() => {});
        return {
          status: 304,
          finalUrl: currentUrl,
          etag,
          lastModified,
          contentType,
          body: "",
          notModified: true,
          ...(responseHeaders ? { responseHeaders } : {}),
        };
      }

      const contentLengthHeader = res.headers.get("content-length");
      if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error(
          `Response Content-Length (${contentLengthHeader}) exceeds cap (${maxBytes})`
        );
      }

      if (!res.body) {
        return {
          status: res.status,
          finalUrl: currentUrl,
          etag,
          lastModified,
          contentType,
          body: "",
          notModified: false,
          ...(responseHeaders ? { responseHeaders } : {}),
        };
      }

      const combined = await readStreamCapped(res.body, maxBytes, controller.signal, timeoutMs);
      const isGzip =
        (options.decompressGzip ||
          contentType.toLowerCase().includes("gzip") ||
          currentParsed.pathname.toLowerCase().endsWith(".gz")) &&
        combined.byteLength >= 2 &&
        combined[0] === 0x1f &&
        combined[1] === 0x8b;

      const decodedBytes = isGzip
        ? await readStreamCapped(
            new Blob([combined]).stream().pipeThrough(new DecompressionStream("gzip")),
            maxBytes,
            controller.signal,
            timeoutMs
          )
        : combined;

      const body = decodeResponseBytes(decodedBytes, contentType);
      return {
        status: res.status,
        finalUrl: currentUrl,
        etag,
        lastModified,
        contentType,
        body,
        notModified: false,
        ...(responseHeaders ? { responseHeaders } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
