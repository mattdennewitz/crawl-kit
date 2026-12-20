import { decodeResponseBytes } from "./charset.js";
import type { ContextDevChangeInfo, ContextDevScrapeMetadata } from "./context-dev.js";
import {
  type FetchTextOptions,
  type FetchTextResult,
  assertSafeUrl,
  fetchTextCapped,
  readStreamCapped,
} from "./ssrf.js";
import {
  classifyBlockResponse,
  extractCapturedResponseHeaders,
  isChallengeOrBlockedResponse,
  isStorefrontLockoutResponse,
} from "./waf.js";

export { classifyBlockResponse, isChallengeOrBlockedResponse, isStorefrontLockoutResponse };

export type FetchTier = "http" | "zyte_http" | "zyte_browser" | "cf_browser" | "context_dev";

export type ZyteNetworkCaptureFilter = {
  filterType: "url" | "resourceType";
  value: string;
  matchType?: "contains" | "startsWith" | "endsWith" | "exact";
  httpResponseBody?: boolean;
};

export interface ZyteExtractedProduct {
  name?: string;
  price?: string;
  regularPrice?: string;
  currency?: string;
  currencyRaw?: string;
  availability?: string;
  description?: string;
  sku?: string;
  mpn?: string;
  gtin?: Array<{ type?: string; value?: string } | string>;
  brand?: { name?: string };
  mainImage?: { url?: string };
  images?: Array<{ url?: string }>;
  variants?: Array<Record<string, unknown>>;
  metadata?: { probability?: number };
  [key: string]: unknown;
}

export interface FetcherCapabilities {
  browser?: boolean;
  networkCapture?: boolean;
  productExtraction?: boolean;
}

export interface CapturedJsonResponse {
  url: string;
  status: number;
  body: string;
}

export interface FetchRequest extends FetchTextOptions {
  url: string;
  tier?: FetchTier;
  captureJsonResponses?: boolean;
  networkCaptureFilters?: ZyteNetworkCaptureFilter[];
  extractProduct?: boolean;
}

export interface FetchResponse extends FetchTextResult {
  tierUsed: FetchTier;
  capturedJsonResponses?: CapturedJsonResponse[];
  extractedProduct?: ZyteExtractedProduct | null;
  markdown?: string;
  contextChanges?: ContextDevChangeInfo | null;
  contextMetadata?: ContextDevScrapeMetadata | null;
}

export interface Fetcher {
  readonly capabilities?: FetcherCapabilities;
  readonly supportedTiers?: readonly FetchTier[];
  fetch(request: FetchRequest): Promise<FetchResponse>;
}

export interface HttpFetcherDefaults {
  userAgent?: string;
  maxBytes?: number;
  timeoutMs?: number;
  fetchText?: typeof fetchTextCapped;
}

/**
 * Creates a standard SSRF-safe HTTP fetcher wrapping `fetchTextCapped`.
 */
export function createHttpFetcher(defaults: HttpFetcherDefaults = {}): Fetcher {
  const fetchImpl = defaults.fetchText ?? fetchTextCapped;
  return {
    capabilities: {
      browser: false,
      networkCapture: false,
      productExtraction: false,
    },
    supportedTiers: ["http"],
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      const res = await fetchImpl(request.url, {
        headers: request.headers,
        maxBytes: request.maxBytes ?? defaults.maxBytes,
        timeoutMs: request.timeoutMs ?? defaults.timeoutMs,
        maxRedirects: request.maxRedirects,
        userAgent: request.userAgent ?? defaults.userAgent,
        decompressGzip: request.decompressGzip,
      });
      return {
        ...res,
        tierUsed: "http",
      };
    },
  };
}

export interface ZyteFetcherConfig {
  apiKey: string;
  endpoint?: string;
  defaultMode?: "http" | "browser";
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

interface ZyteHeaderEntry {
  name?: string;
  value?: string;
}

interface ZyteNetworkCaptureEntry {
  url?: string;
  statusCode?: number;
  headers?: ZyteHeaderEntry[] | Record<string, string>;
  httpResponseHeaders?: ZyteHeaderEntry[] | Record<string, string>;
  httpResponseBody?: string;
}

interface ZyteExtractResponse {
  url?: string;
  statusCode?: number;
  httpResponseBody?: string;
  httpResponseHeaders?: ZyteHeaderEntry[] | Record<string, string>;
  browserHtml?: string;
  networkCapture?: ZyteNetworkCaptureEntry[];
  product?: ZyteExtractedProduct;
}

function estimateBase64DecodedBytes(compactB64: string): number {
  const len = compactB64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (compactB64.endsWith("==")) padding = 2;
  else if (compactB64.endsWith("=")) padding = 1;
  return Math.floor((len * 3) / 4) - padding;
}

function decodeBase64Bytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function getZyteHeader(
  headers: ZyteHeaderEntry[] | Record<string, string> | undefined,
  targetName: string
): string | null {
  if (!headers) return null;
  const targetLower = targetName.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h.name?.toLowerCase() === targetLower && typeof h.value === "string") {
        return h.value;
      }
    }
    return null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower && typeof v === "string") {
      return v;
    }
  }
  return null;
}

const MAX_CAPTURED_JSON_BYTES = 256 * 1024;
const MAX_CAPTURED_JSON_COUNT = 20;
const TEXT_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");
const EXCLUDED_ZYTE_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "if-none-match",
  "if-modified-since",
]);
const DEFAULT_ZYTE_NETWORK_CAPTURE_FILTERS: ZyteNetworkCaptureFilter[] = [
  { filterType: "resourceType", value: "xhr", httpResponseBody: true },
  { filterType: "resourceType", value: "fetch", httpResponseBody: true },
];

function isNonJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("image/") ||
    lower.startsWith("font/") ||
    lower.startsWith("audio/") ||
    lower.startsWith("video/") ||
    lower.includes("text/css") ||
    lower.includes("javascript")
  );
}

function extractCapturedJsonResponses(
  entries: ZyteNetworkCaptureEntry[] | undefined
): CapturedJsonResponse[] {
  if (!entries || entries.length === 0) return [];
  const results: CapturedJsonResponse[] = [];

  for (const entry of entries) {
    if (results.length >= MAX_CAPTURED_JSON_COUNT) break;
    if (!entry.url || !entry.httpResponseBody) continue;

    const rawHeaders = entry.headers ?? entry.httpResponseHeaders;
    const contentType = getZyteHeader(rawHeaders, "content-type") ?? "";
    if (isNonJsonContentType(contentType)) continue;

    const rawBody = entry.httpResponseBody;
    // Reject oversized base64 or plaintext payloads before decoding.
    if (rawBody.length > MAX_CAPTURED_JSON_BYTES * 2) continue;
    const rawTrimmed = rawBody.trim();
    const isPlaintextJson = rawTrimmed.startsWith("{") || rawTrimmed.startsWith("[");

    let decoded: string;
    if (isPlaintextJson) {
      if (TEXT_ENCODER.encode(rawBody).byteLength > MAX_CAPTURED_JSON_BYTES) {
        continue;
      }
      decoded = rawBody;
    } else {
      const compactB64 = /\s/.test(rawBody) ? rawBody.replace(/\s+/g, "") : rawBody;
      if (estimateBase64DecodedBytes(compactB64) > MAX_CAPTURED_JSON_BYTES) {
        continue;
      }
      try {
        const bytes = decodeBase64Bytes(compactB64);
        if (bytes.byteLength > MAX_CAPTURED_JSON_BYTES) continue;
        decoded = UTF8_DECODER.decode(bytes);
      } catch {
        continue;
      }
    }

    const trimmed = decoded.trim();
    const looksLikeJson =
      contentType.toLowerCase().includes("json") ||
      trimmed.startsWith("{") ||
      trimmed.startsWith("[");
    if (!looksLikeJson) continue;

    results.push({
      url: entry.url,
      status: typeof entry.statusCode === "number" ? entry.statusCode : 200,
      body: decoded,
    });
  }

  return results;
}

/**
 * Creates a fetcher backed by Zyte Extract API supporting HTTP and browser modes
 * plus optional XHR/fetch JSON network capture.
 */
export function createZyteFetcher(config: ZyteFetcherConfig): Fetcher {
  const endpoint = config.endpoint ?? "https://api.zyte.com/v1/extract";
  const fetchFn = config.fetchFn ?? fetch;

  return {
    capabilities: {
      browser: true,
      networkCapture: true,
      productExtraction: true,
    },
    supportedTiers: ["zyte_http", "zyte_browser"],
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      const safeUrl = assertSafeUrl(request.url).toString();
      const timeoutMs = request.timeoutMs ?? config.timeoutMs ?? 45_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
      }
      const maxBytes = request.maxBytes;
      if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
        throw new Error(`Invalid maxBytes: ${maxBytes}`);
      }

      const useBrowser =
        request.tier === "zyte_browser" ||
        Boolean(request.captureJsonResponses) ||
        (request.tier !== "zyte_http" && config.defaultMode === "browser");

      const tierUsed: FetchTier = useBrowser ? "zyte_browser" : "zyte_http";
      const payload: Record<string, unknown> = { url: safeUrl };
      if (useBrowser) {
        payload.browserHtml = true;
        if (request.captureJsonResponses) {
          payload.networkCapture =
            request.networkCaptureFilters && request.networkCaptureFilters.length > 0
              ? request.networkCaptureFilters
              : DEFAULT_ZYTE_NETWORK_CAPTURE_FILTERS;
        }
      } else {
        payload.httpResponseBody = true;
        payload.httpResponseHeaders = true;
        if (request.headers) {
          const customHttpRequestHeaders = Object.entries(request.headers)
            .filter(([name]) => !EXCLUDED_ZYTE_REQUEST_HEADERS.has(name.toLowerCase()))
            .map(([name, value]) => ({ name, value }));
          if (customHttpRequestHeaders.length > 0) {
            payload.customHttpRequestHeaders = customHttpRequestHeaders;
          }
        }
      }

      if (request.extractProduct) {
        payload.product = true;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            Authorization: `Basic ${btoa(`${config.apiKey}:`)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Zyte API HTTP ${res.status}: ${text.slice(0, 300)}`);
        }

        const rawData: unknown = await res.json();
        if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
          throw new Error("Zyte API returned unexpected JSON payload");
        }
        const data = rawData as ZyteExtractResponse;
        const status = typeof data.statusCode === "number" ? data.statusCode : 200;
        let finalUrl = safeUrl;
        if (data.url) {
          try {
            finalUrl = assertSafeUrl(data.url).toString();
          } catch {
            finalUrl = safeUrl;
          }
        }
        const etag = getZyteHeader(data.httpResponseHeaders, "etag");
        const lastModified = getZyteHeader(data.httpResponseHeaders, "last-modified");
        const contentType =
          getZyteHeader(data.httpResponseHeaders, "content-type") ??
          (useBrowser ? "text/html; charset=utf-8" : "");
        const responseHeaders = extractCapturedResponseHeaders(data.httpResponseHeaders);

        let body = "";
        if (typeof data.browserHtml === "string") {
          if (
            maxBytes !== undefined &&
            TEXT_ENCODER.encode(data.browserHtml).byteLength > maxBytes
          ) {
            throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
          }
          body = data.browserHtml;
        } else if (typeof data.httpResponseBody === "string") {
          const compactB64 = /\s/.test(data.httpResponseBody)
            ? data.httpResponseBody.replace(/\s+/g, "")
            : data.httpResponseBody;
          if (maxBytes !== undefined && estimateBase64DecodedBytes(compactB64) > maxBytes) {
            throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
          }
          let bytes: Uint8Array<ArrayBuffer>;
          try {
            bytes = decodeBase64Bytes(compactB64);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`Zyte API returned invalid base64 httpResponseBody: ${msg}`);
          }
          if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
            throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
          }

          const contentEncoding = (
            getZyteHeader(data.httpResponseHeaders, "content-encoding") ?? ""
          ).toLowerCase();
          const isGzip =
            (request.decompressGzip ||
              contentType.toLowerCase().includes("gzip") ||
              contentEncoding.includes("gzip") ||
              new URL(finalUrl).pathname.toLowerCase().endsWith(".gz")) &&
            bytes.byteLength >= 2 &&
            bytes[0] === 0x1f &&
            bytes[1] === 0x8b;

          const isDeflate =
            !isGzip &&
            contentEncoding.includes("deflate") &&
            bytes.byteLength >= 2 &&
            ((bytes[0] as number) & 0x0f) === 0x08 &&
            (((bytes[0] as number) << 8) | (bytes[1] as number)) % 31 === 0;

          const decodedBytes = isGzip
            ? await readStreamCapped(
                new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
                maxBytes ?? 16 * 1024 * 1024,
                controller.signal,
                timeoutMs
              )
            : isDeflate
              ? await readStreamCapped(
                  new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")),
                  maxBytes ?? 16 * 1024 * 1024,
                  controller.signal,
                  timeoutMs
                )
              : bytes;

          body = decodeResponseBytes(decodedBytes, contentType);
        }

        const capturedJsonResponses = request.captureJsonResponses
          ? extractCapturedJsonResponses(data.networkCapture)
          : undefined;

        return {
          status,
          finalUrl,
          etag,
          lastModified,
          contentType,
          body,
          notModified: status === 304,
          tierUsed,
          capturedJsonResponses,
          ...(responseHeaders ? { responseHeaders } : {}),
          ...(request.extractProduct ? { extractedProduct: data.product ?? null } : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface EscalationHintStore {
  getPreferredTierIndex(hostname: string): number | null | Promise<number | null>;
  setPreferredTierIndex(hostname: string, tierIndex: number, ttlMs: number): void | Promise<void>;
}

export interface MemoryEscalationHintStoreOptions {
  maxEntries?: number;
  now?: () => number;
}

/**
 * Bounded in-memory LRU + TTL store remembering which fetcher tier succeeded
 * after a block on a given hostname so subsequent requests can skip blocked tiers.
 */
export function createMemoryEscalationHintStore(
  options: MemoryEscalationHintStoreOptions = {}
): EscalationHintStore {
  const maxEntries =
    options.maxEntries !== undefined && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.floor(options.maxEntries))
      : 1000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { tierIndex: number; expiresAtMs: number }>();

  const normalizeHost = (raw: string): string => raw.trim().toLowerCase().replace(/\.+$/, "");

  return {
    getPreferredTierIndex(hostname: string): number | null {
      const key = normalizeHost(hostname);
      if (!key) return null;
      const entry = entries.get(key);
      if (!entry) return null;
      if (now() >= entry.expiresAtMs) {
        entries.delete(key);
        return null;
      }
      // Refresh LRU position
      entries.delete(key);
      entries.set(key, entry);
      return entry.tierIndex;
    },
    setPreferredTierIndex(hostname: string, tierIndex: number, ttlMs: number): void {
      const key = normalizeHost(hostname);
      if (!key || !Number.isInteger(tierIndex) || tierIndex < 0) return;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        entries.delete(key);
        return;
      }
      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) {
          entries.delete(oldestKey);
        }
      }
      entries.set(key, { tierIndex, expiresAtMs: now() + ttlMs });
    },
  };
}

export interface EscalatingFetcherOptions {
  shouldEscalate?: (res: FetchResponse) => boolean;
  shouldEscalateOnError?: (err: unknown) => boolean;
  /** When false (default true), HTTP 429 / rate-limit responses do not escalate to paid tiers. */
  escalateOnRateLimit?: boolean;
  /** Optional per-hostname store remembering escalated tiers across requests. */
  escalationHintStore?: EscalationHintStore;
  /** TTL for sticky escalation hints in milliseconds (default 10 minutes). */
  escalationHintTtlMs?: number;
  canEscalate?: (tierIndex: number, url: string) => boolean | Promise<boolean>;
  onEscalate?: (info: {
    fromTier?: FetchTier;
    toTierIndex: number;
    url: string;
    reason: string;
  }) => void | Promise<void>;
  onTierError?: (info: {
    tierIndex: number;
    url: string;
    error: unknown;
  }) => void | Promise<void>;
}

const DEFAULT_ESCALATION_HINT_TTL_MS = 10 * 60_000;

function extractHostnameSafe(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "") || null;
  } catch {
    return null;
  }
}

function defaultShouldEscalateOnError(err: unknown): boolean {
  if (
    err instanceof Error &&
    /^Invalid (?:URL|timeoutMs|maxBytes|maxRedirects):|^Blocked |^Response (?:body exceeded|Content-Length .* exceeds cap)/i.test(
      err.message
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Wraps an ordered list of fetchers (e.g. HTTP -> Zyte -> Browser) and escalates
 * to the next tier only when `shouldEscalate` triggers and `canEscalate` permits it.
 */
export function createEscalatingFetcher(
  tiers: Fetcher[],
  options: EscalatingFetcherOptions = {}
): Fetcher {
  if (tiers.length === 0) {
    throw new Error("createEscalatingFetcher requires at least one Fetcher");
  }
  const escalateOnRateLimit = options.escalateOnRateLimit ?? true;
  const escalationHintTtlMs =
    options.escalationHintTtlMs !== undefined && Number.isFinite(options.escalationHintTtlMs)
      ? Math.max(0, options.escalationHintTtlMs)
      : DEFAULT_ESCALATION_HINT_TTL_MS;
  const customShouldEscalate = options.shouldEscalate;
  const evaluateShouldEscalate = (res: FetchResponse, requestedUrl: string): boolean => {
    if (customShouldEscalate) {
      return customShouldEscalate(res);
    }
    const classification = classifyBlockResponse(res, { requestedUrl });
    return (
      classification.blocked &&
      classification.escalatable &&
      (escalateOnRateLimit || classification.category !== "rate_limit")
    );
  };
  const shouldEscalateOnError = options.shouldEscalateOnError ?? defaultShouldEscalateOnError;

  const aggregatedTiers = Array.from(new Set(tiers.flatMap((t) => t.supportedTiers ?? [])));
  const capabilities: FetcherCapabilities = {
    browser: tiers.some((t) => t.capabilities?.browser === true),
    networkCapture: tiers.some((t) => t.capabilities?.networkCapture === true),
    productExtraction: tiers.some((t) => t.capabilities?.productExtraction === true),
  };

  return {
    capabilities,
    ...(aggregatedTiers.length > 0 ? { supportedTiers: aggregatedTiers } : {}),
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      const requestedTier = request.tier;
      const hasExplicitTierMatch = requestedTier
        ? tiers.some((t) => t.supportedTiers?.includes(requestedTier))
        : false;
      const requiresBrowser =
        Boolean(request.captureJsonResponses) ||
        requestedTier === "zyte_browser" ||
        requestedTier === "cf_browser";
      const requiresNetworkCapture = Boolean(request.captureJsonResponses);
      const requiresProductExtraction = Boolean(request.extractProduct);
      const hasBrowserTier = tiers.some((t) => t.capabilities?.browser === true);
      const hasNetworkCaptureTier = tiers.some((t) => t.capabilities?.networkCapture === true);
      const hasProductExtractionTier = tiers.some(
        (t) => t.capabilities?.productExtraction === true
      );

      const eligibleIndices: number[] = [];
      for (let i = 0; i < tiers.length; i++) {
        const tier = tiers[i];
        if (!tier) continue;
        if (requestedTier) {
          if (tier.supportedTiers) {
            if (!tier.supportedTiers.includes(requestedTier)) {
              continue;
            }
          } else if (hasExplicitTierMatch) {
            continue;
          }
        }
        if (
          requiresBrowser &&
          (tier.capabilities?.browser === false ||
            (hasBrowserTier && tier.capabilities?.browser !== true))
        ) {
          continue;
        }
        if (
          requiresNetworkCapture &&
          (tier.capabilities?.networkCapture === false ||
            (hasNetworkCaptureTier && tier.capabilities?.networkCapture !== true))
        ) {
          continue;
        }
        if (
          requiresProductExtraction &&
          (tier.capabilities?.productExtraction === false ||
            (hasProductExtractionTier && tier.capabilities?.productExtraction !== true))
        ) {
          continue;
        }
        eligibleIndices.push(i);
      }

      if (eligibleIndices.length === 0) {
        throw new Error("No eligible fetcher tiers available");
      }

      const hostname = extractHostnameSafe(request.url);
      let startPos = 0;
      let preApprovedFirstTier = false;
      const deniedTierIndices = new Set<number>();

      if (options.escalationHintStore && !requestedTier && hostname && eligibleIndices.length > 1) {
        const hintIndex = await options.escalationHintStore.getPreferredTierIndex(hostname);
        if (
          hintIndex !== null &&
          Number.isInteger(hintIndex) &&
          hintIndex > (eligibleIndices[0] as number)
        ) {
          const hintPos = eligibleIndices.indexOf(hintIndex);
          if (hintPos > 0) {
            if (options.canEscalate) {
              const allowed = await options.canEscalate(hintIndex, request.url);
              if (allowed) {
                startPos = hintPos;
                preApprovedFirstTier = true;
              } else {
                deniedTierIndices.add(hintIndex);
              }
            } else {
              startPos = hintPos;
            }
          }
        }
      }

      let escalatedFromBlock = false;

      for (let pos = startPos; pos < eligibleIndices.length; pos++) {
        const tierIndex = eligibleIndices[pos] as number;
        const tier = tiers[tierIndex];
        if (!tier) continue;

        if (pos === startPos && tierIndex > 0 && !preApprovedFirstTier && options.canEscalate) {
          const allowed = deniedTierIndices.has(tierIndex)
            ? false
            : await options.canEscalate(tierIndex, request.url);
          if (!allowed) {
            deniedTierIndices.add(tierIndex);
            throw new Error(`Escalation to tier ${tierIndex} blocked by canEscalate`);
          }
        }

        const nextTierIndex = eligibleIndices[pos + 1];

        try {
          const res = await tier.fetch(request);
          const shouldEsc = evaluateShouldEscalate(res, request.url);
          if (!shouldEsc) {
            if (
              escalatedFromBlock &&
              options.escalationHintStore &&
              hostname &&
              escalationHintTtlMs > 0
            ) {
              await options.escalationHintStore.setPreferredTierIndex(
                hostname,
                tierIndex,
                escalationHintTtlMs
              );
            }
            return res;
          }
          if (nextTierIndex === undefined) {
            return res;
          }
          if (options.canEscalate) {
            const allowed = deniedTierIndices.has(nextTierIndex)
              ? false
              : await options.canEscalate(nextTierIndex, request.url);
            if (!allowed) {
              deniedTierIndices.add(nextTierIndex);
              return res;
            }
          }
          escalatedFromBlock = true;
          if (options.onEscalate) {
            await options.onEscalate({
              fromTier: res.tierUsed,
              toTierIndex: nextTierIndex,
              url: request.url,
              reason: `response_status_${res.status}`,
            });
          }
        } catch (err) {
          if (options.onTierError) {
            await options.onTierError({
              tierIndex,
              url: request.url,
              error: err,
            });
          }
          if (!shouldEscalateOnError(err) || nextTierIndex === undefined) {
            throw err;
          }
          if (options.canEscalate) {
            const allowed = deniedTierIndices.has(nextTierIndex)
              ? false
              : await options.canEscalate(nextTierIndex, request.url);
            if (!allowed) {
              deniedTierIndices.add(nextTierIndex);
              throw err;
            }
          }
          if (options.onEscalate) {
            await options.onEscalate({
              toTierIndex: nextTierIndex,
              url: request.url,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      throw new Error("Exhausted fetcher tiers without result");
    },
  };
}
