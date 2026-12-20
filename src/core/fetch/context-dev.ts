import { extractJsonLdNodes } from "../parse/jsonld.js";
import { ContextDevApiError } from "../search/context-dev.js";
import type { FetchRequest, FetchResponse, Fetcher } from "./fetcher.js";
import { assertSafeUrl, readStreamCapped } from "./ssrf.js";
import { extractCapturedResponseHeaders } from "./waf.js";

export type ContextDevCompareBy = "content" | "etag";

export interface ContextDevChangeInfo {
  status: "new" | "changed" | "unchanged";
  previousScrapeAt: string | null;
  contentHash: string | null;
  diff: string | null;
  checks: Record<string, unknown> | null;
}

export interface ContextDevScrapeMetadata {
  title?: string;
  description?: string;
  canonicalUrl?: string;
  image?: string;
  openGraph?: Record<string, string | string[]>;
  alternates?: Array<{ href: string; hreflang?: string; type?: string; title?: string }>;
  jsonLd?: Array<Record<string, unknown>>;
  additionalMeta?: Record<string, string | string[]>;
  [key: string]: unknown;
}

export interface ContextDevScrapeFetchResponse extends FetchResponse {
  markdown?: string;
  contextChanges?: ContextDevChangeInfo | null;
  contextMetadata?: ContextDevScrapeMetadata | null;
}

export interface ContextDevScrapeRequest extends FetchRequest {
  country?: string;
  mainContentOnly?: boolean;
  includeChanges?: boolean;
  includeDiff?: boolean;
  changesCompareBy?: ContextDevCompareBy[];
  changesStreamId?: string;
  includeHtml?: boolean;
  includeMarkdown?: boolean;
}

export interface ContextDevFetcher extends Fetcher {
  fetch(request: ContextDevScrapeRequest): Promise<ContextDevScrapeFetchResponse>;
}

export interface ContextDevFetcherConfig {
  apiKey: string;
  endpoint?: string;
  timeoutMs?: number;
  maxBytes?: number;
  defaultCountry?: string;
  defaultMainContentOnly?: boolean;
  defaultIncludeMarkdown?: boolean;
  defaultIncludeChanges?: boolean;
  defaultIncludeDiff?: boolean;
  defaultChangesCompareBy?: ContextDevCompareBy[];
  defaultChangesStreamId?: string;
  fetchFn?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializeJsonLd(data: Record<string, unknown> | readonly unknown[]): string | null {
  try {
    return JSON.stringify(data)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  } catch {
    return null;
  }
}

function camelToSnakeCase(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function allStringValues(val: unknown): string[] {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    return val
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

const HYDRATED_META_PREFIXES = ["og:", "product:", "article:", "music:", "book:", "twitter:"];
const TEXT_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

function isHydratableAdditionalMetaKey(lowerKey: string): boolean {
  return HYDRATED_META_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
}

const MAX_CANONICAL_DEPTH = 32;

function canonicalizeForSignature(value: unknown, seen: WeakSet<object>, depth = 0): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_CANONICAL_DEPTH) {
    return "[MaxDepth]";
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForSignature(item, seen, depth + 1));
    }
    const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeForSignature(record[key], seen, depth + 1);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

function safeJsonSignature(value: unknown): string | null {
  try {
    return JSON.stringify(canonicalizeForSignature(value, new WeakSet()));
  } catch {
    return null;
  }
}

/**
 * Re-injects missing `<head>` metadata (`<title>`, `<meta>`, `<link rel="canonical">`,
 * `hreflang` alternates, OpenGraph/structured meta tags, and JSON-LD scripts) returned by
 * Context.dev's `metadata` object back into HTML (especially when `mainContentOnly: true`
 * strips the document `<head>`).
 */
export function hydrateHtmlWithContextMetadata(
  htmlBody: string,
  metadata: Record<string, unknown>
): string {
  if (htmlBody.trimStart().startsWith("<?xml")) {
    return htmlBody;
  }
  if (Object.keys(metadata).length === 0) {
    return htmlBody;
  }

  const headTags: string[] = [];
  const emittedMetaKeys = new Set<string>();
  const headCloseIdx = htmlBody.search(/<\/head>/i);
  const headCheckSlice =
    headCloseIdx !== -1 ? htmlBody.slice(0, headCloseIdx) : htmlBody.slice(0, 65_536);

  if (
    typeof metadata.title === "string" &&
    metadata.title.trim() &&
    !/<title\b/i.test(headCheckSlice)
  ) {
    headTags.push(`<title>${escapeHtml(metadata.title.trim())}</title>`);
  }

  if (
    typeof metadata.description === "string" &&
    metadata.description.trim() &&
    !/name=["']description["']/i.test(headCheckSlice)
  ) {
    headTags.push(
      `<meta name="description" content="${escapeHtml(metadata.description.trim())}" />`
    );
    emittedMetaKeys.add("description");
  }

  if (
    typeof metadata.canonicalUrl === "string" &&
    metadata.canonicalUrl.trim() &&
    !/rel=["'][^"']*\bcanonical\b/i.test(headCheckSlice)
  ) {
    headTags.push(`<link rel="canonical" href="${escapeHtml(metadata.canonicalUrl.trim())}" />`);
  }

  if (Array.isArray(metadata.alternates) && !/<link\b[^>]*\bhreflang=/i.test(headCheckSlice)) {
    for (const entry of metadata.alternates) {
      if (!isRecord(entry)) continue;
      const href = typeof entry.href === "string" ? entry.href.trim() : "";
      const hreflang = typeof entry.hreflang === "string" ? entry.hreflang.trim() : "";
      if (href && hreflang) {
        headTags.push(
          `<link rel="alternate" hreflang="${escapeHtml(hreflang)}" href="${escapeHtml(href)}" />`
        );
      }
    }
  }

  if (isRecord(metadata.openGraph)) {
    for (const [key, rawVal] of Object.entries(metadata.openGraph)) {
      const strippedKey = key.trim().replace(/^og:/i, "");
      if (!strippedKey) continue;
      const propName = `og:${camelToSnakeCase(strippedKey)}`;
      const lowerProp = propName.toLowerCase();
      if (emittedMetaKeys.has(lowerProp)) continue;
      const keyPattern = new RegExp(`(?:property|name)=["']${escapeRegex(propName)}["']`, "i");
      if (keyPattern.test(headCheckSlice)) continue;
      const values = allStringValues(rawVal);
      if (values.length === 0) continue;
      emittedMetaKeys.add(lowerProp);
      for (const val of values) {
        headTags.push(`<meta property="${escapeHtml(propName)}" content="${escapeHtml(val)}" />`);
      }
    }
  }

  if (isRecord(metadata.additionalMeta)) {
    for (const [key, rawVal] of Object.entries(metadata.additionalMeta)) {
      const trimmedKey = key.trim();
      const lowerKey = trimmedKey.toLowerCase();
      if (!isHydratableAdditionalMetaKey(lowerKey)) continue;
      if (emittedMetaKeys.has(lowerKey)) continue;
      const keyPattern = new RegExp(`(?:property|name)=["']${escapeRegex(trimmedKey)}["']`, "i");
      if (keyPattern.test(headCheckSlice)) continue;
      const values = allStringValues(rawVal);
      if (values.length === 0) continue;
      emittedMetaKeys.add(lowerKey);
      const attrName = lowerKey.startsWith("twitter:") ? "name" : "property";
      for (const val of values) {
        headTags.push(
          `<meta ${attrName}="${escapeHtml(trimmedKey)}" content="${escapeHtml(val)}" />`
        );
      }
    }
  }

  if (
    typeof metadata.image === "string" &&
    metadata.image.trim() &&
    !/property=["']og:image["']/i.test(headCheckSlice) &&
    !emittedMetaKeys.has("og:image")
  ) {
    headTags.push(`<meta property="og:image" content="${escapeHtml(metadata.image.trim())}" />`);
    emittedMetaKeys.add("og:image");
  }

  if (Array.isArray(metadata.jsonLd) && metadata.jsonLd.length > 0) {
    const existingJsonLdSignatures = new Set<string>();
    if (/application\/ld\+json/i.test(htmlBody)) {
      for (const existingNode of extractJsonLdNodes(htmlBody)) {
        const sig = safeJsonSignature(existingNode);
        if (sig) existingJsonLdSignatures.add(sig);
      }
    }

    for (const block of metadata.jsonLd) {
      if (!isRecord(block) && !Array.isArray(block)) continue;
      const serialized = serializeJsonLd(block);
      if (serialized === null) continue;

      if (Array.isArray(block)) {
        const blockRecords = block.filter(isRecord);
        if (blockRecords.length > 0) {
          const sigs = blockRecords.map((item) => safeJsonSignature(item));
          const allPresent = sigs.every((sig) => sig !== null && existingJsonLdSignatures.has(sig));
          if (allPresent || htmlBody.includes(serialized)) {
            continue;
          }
          for (const sig of sigs) {
            if (sig) existingJsonLdSignatures.add(sig);
          }
          headTags.push(`<script type="application/ld+json">${serialized}</script>`);
          continue;
        }
      }

      const rawJson = safeJsonSignature(block);
      if (
        htmlBody.includes(serialized) ||
        (rawJson && (htmlBody.includes(rawJson) || existingJsonLdSignatures.has(rawJson)))
      ) {
        continue;
      }
      if (rawJson) existingJsonLdSignatures.add(rawJson);
      headTags.push(`<script type="application/ld+json">${serialized}</script>`);
    }
  }

  if (headTags.length === 0) {
    return htmlBody;
  }

  const headBlock = headTags.join("\n");
  if (headCloseIdx !== -1) {
    return `${htmlBody.slice(0, headCloseIdx)}${headBlock}\n${htmlBody.slice(headCloseIdx)}`;
  }
  const htmlOpenMatch = htmlBody.match(/<html\b[^>]*>/i);
  if (htmlOpenMatch && htmlOpenMatch.index !== undefined) {
    const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
    return `${htmlBody.slice(0, insertAt)}\n<head>\n${headBlock}\n</head>\n${htmlBody.slice(insertAt)}`;
  }
  return `<!doctype html><html><head>\n${headBlock}\n</head><body>${htmlBody}</body></html>`;
}

function unwrapFormatData(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if ("data" in raw) return raw.data;
  return raw;
}

function extractStringFormat(raw: unknown): string {
  const unwrapped = unwrapFormatData(raw);
  if (typeof unwrapped === "string") return unwrapped;
  if (isRecord(unwrapped)) {
    if (typeof unwrapped.content === "string") return unwrapped.content;
    if (typeof unwrapped.html === "string") return unwrapped.html;
    if (typeof unwrapped.markdown === "string") return unwrapped.markdown;
    if (typeof unwrapped.text === "string") return unwrapped.text;
  }
  return "";
}

function extractFormatFailure(raw: unknown): { errorCode: string; message: string } | null {
  if (!isRecord(raw)) return null;
  if (raw.success !== false) return null;
  const errorCode =
    typeof raw.error_code === "string" && raw.error_code.trim()
      ? raw.error_code.trim().toUpperCase()
      : "FORMAT_FAILED";
  const message =
    typeof raw.message === "string" && raw.message.trim()
      ? raw.message.trim()
      : `Context.dev output failed (${errorCode})`;
  return { errorCode, message };
}

function parseContextChanges(raw: unknown): ContextDevChangeInfo | null {
  const unwrapped = unwrapFormatData(raw);
  if (!isRecord(unwrapped)) return null;
  const rawStatus =
    typeof unwrapped.status === "string" ? unwrapped.status.trim().toLowerCase() : "";
  if (rawStatus !== "new" && rawStatus !== "changed" && rawStatus !== "unchanged") {
    return null;
  }
  return {
    status: rawStatus,
    previousScrapeAt:
      typeof unwrapped.previousScrapeAt === "string" ? unwrapped.previousScrapeAt : null,
    contentHash: typeof unwrapped.contentHash === "string" ? unwrapped.contentHash : null,
    diff: typeof unwrapped.diff === "string" ? unwrapped.diff : null,
    checks: isRecord(unwrapped.checks) ? unwrapped.checks : null,
  };
}

function emptyStatusResponse(
  status: number,
  finalUrl: string,
  metadataRoot: Record<string, unknown>,
  responseHeaders?: Record<string, string>
): ContextDevScrapeFetchResponse {
  return {
    status,
    finalUrl,
    etag: null,
    lastModified: null,
    contentType: "text/html; charset=utf-8",
    body: "",
    notModified: false,
    tierUsed: "context_dev",
    contextChanges: null,
    contextMetadata:
      Object.keys(metadataRoot).length > 0 ? (metadataRoot as ContextDevScrapeMetadata) : null,
    ...(responseHeaders ? { responseHeaders } : {}),
  };
}

/**
 * Domain-neutral crawl-kit Fetcher adapter backed by Context.dev `POST /v1/web/scrape`
 * with built-in change detection (`formats.changes: true`), line diffs (`changesParams.diff: true`),
 * main-content filtering, and `<head>` metadata hydration.
 */
export function createContextDevFetcher(config: ContextDevFetcherConfig): ContextDevFetcher {
  const endpoint = config.endpoint ?? "https://api.context.dev/v1/web/scrape";
  const fetchFn = config.fetchFn ?? fetch;

  return {
    capabilities: {
      browser: true,
      networkCapture: false,
      productExtraction: false,
    },
    supportedTiers: ["context_dev"],
    async fetch(request: ContextDevScrapeRequest): Promise<ContextDevScrapeFetchResponse> {
      if (!config.apiKey || !config.apiKey.trim()) {
        throw new Error("CONTEXT_DEV_API_KEY is required for ContextDevFetcher");
      }

      const safeUrl = assertSafeUrl(request.url).toString();
      const parsedUrl = new URL(safeUrl);
      const timeoutMs = request.timeoutMs ?? config.timeoutMs ?? 45_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
      }
      const maxBytes = request.maxBytes ?? config.maxBytes;
      if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
        throw new Error(`Invalid maxBytes: ${maxBytes}`);
      }

      const isXmlOrSitemap =
        /\.(?:xml|xml\.gz)$/i.test(parsedUrl.pathname) ||
        /(?:^|\/)(?:xml)?sitemap(?:\.[^/?#]+)?$/i.test(parsedUrl.pathname);
      const includeHtml = request.includeHtml ?? true;
      const includeMarkdown =
        request.includeMarkdown ??
        (isXmlOrSitemap ? false : (config.defaultIncludeMarkdown ?? true));
      const includeChanges =
        request.includeChanges ?? (isXmlOrSitemap ? false : (config.defaultIncludeChanges ?? true));
      const includeDiff = request.includeDiff ?? config.defaultIncludeDiff ?? true;
      const mainContentOnly =
        request.mainContentOnly ??
        (isXmlOrSitemap ? false : (config.defaultMainContentOnly ?? true));
      const country = request.country ?? config.defaultCountry;

      const formats: Record<string, boolean> = {};
      if (includeHtml) formats.html = true;
      if (includeMarkdown) formats.markdown = true;
      if (includeChanges) formats.changes = true;

      const sharedParams: Record<string, unknown> = {
        mainContentOnly,
      };
      if (country && /^[A-Z]{2}$/i.test(country.trim())) {
        sharedParams.country = country.trim().toUpperCase();
      }

      const payload: Record<string, unknown> = {
        url: safeUrl,
        formats,
        sharedParams,
      };

      if (includeChanges) {
        const changesParams: Record<string, unknown> = {
          diff: includeDiff,
        };
        const rawCompareBy = request.changesCompareBy ?? config.defaultChangesCompareBy;
        if (rawCompareBy && rawCompareBy.length > 0) {
          changesParams.compareBy = Array.from(new Set(rawCompareBy));
        }
        const streamId = (request.changesStreamId ?? config.defaultChangesStreamId)?.trim();
        if (streamId) {
          changesParams.streamId = streamId;
        }
        payload.changesParams = changesParams;
      }

      if (timeoutMs >= 8_000) {
        payload.timeoutOpts = {
          milliseconds: Math.min(300_000, timeoutMs - 5_000),
          behavior: "fail",
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${config.apiKey.trim()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new ContextDevApiError(
            res.status,
            `Context.dev scrape HTTP ${res.status}: ${text.slice(0, 300)}`
          );
        }

        let rawJson: unknown;
        if (maxBytes !== undefined) {
          const jsonEnvelopeCap = Math.max(maxBytes * 8 + 131_072, maxBytes + 131_072);
          const contentLengthHeader = res.headers.get("content-length");
          if (contentLengthHeader && Number(contentLengthHeader) > jsonEnvelopeCap) {
            await res.body?.cancel().catch(() => {});
            throw new Error(
              `Response Content-Length (${contentLengthHeader}) exceeds cap (${jsonEnvelopeCap})`
            );
          }
          if (res.body) {
            const jsonBytes = await readStreamCapped(
              res.body,
              jsonEnvelopeCap,
              controller.signal,
              timeoutMs
            );
            rawJson = JSON.parse(UTF8_DECODER.decode(jsonBytes));
          } else {
            rawJson = await res.json();
          }
        } else {
          rawJson = await res.json();
        }
        if (!isRecord(rawJson)) {
          throw new Error("Context.dev scrape returned unexpected JSON payload");
        }
        const dataRoot = isRecord(rawJson.data) ? rawJson.data : rawJson;
        const formatsRoot = isRecord(dataRoot.formats) ? dataRoot.formats : dataRoot;
        const metadataRoot = isRecord(dataRoot.metadata) ? dataRoot.metadata : {};
        const responseHeaders = isRecord(metadataRoot.headers)
          ? extractCapturedResponseHeaders(
              Object.fromEntries(
                Object.entries(metadataRoot.headers).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string"
                )
              )
            )
          : undefined;

        const htmlBody = extractStringFormat(formatsRoot.html);
        const markdownBody = extractStringFormat(formatsRoot.markdown);
        const contextChanges = parseContextChanges(formatsRoot.changes);

        const htmlFailure = extractFormatFailure(formatsRoot.html);
        const markdownFailure = extractFormatFailure(formatsRoot.markdown);
        const changesFailure = extractFormatFailure(formatsRoot.changes);

        let finalUrl = safeUrl;
        const rawFinalUrl =
          typeof dataRoot.url === "string"
            ? dataRoot.url
            : typeof metadataRoot.finalUrl === "string"
              ? metadataRoot.finalUrl
              : typeof metadataRoot.url === "string"
                ? metadataRoot.url
                : null;
        if (rawFinalUrl) {
          try {
            finalUrl = assertSafeUrl(rawFinalUrl).toString();
          } catch {
            finalUrl = safeUrl;
          }
        }

        const explicitStatusCode =
          typeof metadataRoot.statusCode === "number"
            ? metadataRoot.statusCode
            : typeof dataRoot.statusCode === "number"
              ? dataRoot.statusCode
              : null;

        const hasRawBody = Boolean(htmlBody || markdownBody);
        const anyNotFound =
          changesFailure?.errorCode === "NOT_FOUND" ||
          (!hasRawBody &&
            (htmlFailure?.errorCode === "NOT_FOUND" || markdownFailure?.errorCode === "NOT_FOUND"));
        const anyBlocked =
          changesFailure?.errorCode === "WEBSITE_BLOCKED" ||
          (!hasRawBody &&
            (htmlFailure?.errorCode === "WEBSITE_BLOCKED" ||
              markdownFailure?.errorCode === "WEBSITE_BLOCKED"));

        if (explicitStatusCode === null || explicitStatusCode < 400) {
          if (anyNotFound) {
            return emptyStatusResponse(404, finalUrl, metadataRoot, responseHeaders);
          }
          if (anyBlocked) {
            return emptyStatusResponse(403, finalUrl, metadataRoot, responseHeaders);
          }
          if (changesFailure) {
            throw new Error(
              `Context.dev changes failed (${changesFailure.errorCode}): ${changesFailure.message}`
            );
          }
          if (!hasRawBody && contextChanges?.status !== "unchanged") {
            const contentFailure = htmlFailure ?? markdownFailure;
            if (contentFailure) {
              throw new Error(
                `Context.dev scrape failed (${contentFailure.errorCode}): ${contentFailure.message}`
              );
            }
          }
        }

        const statusCode = explicitStatusCode ?? 200;
        const shouldHydrateHtml =
          includeHtml &&
          !isXmlOrSitemap &&
          (Boolean(htmlBody) ||
            (Object.keys(metadataRoot).length > 0 && contextChanges?.status !== "unchanged"));
        const hydratedHtmlBody = shouldHydrateHtml
          ? hydrateHtmlWithContextMetadata(htmlBody, metadataRoot)
          : htmlBody;
        const body = hydratedHtmlBody || markdownBody;

        if (maxBytes !== undefined && TEXT_ENCODER.encode(body).byteLength > maxBytes) {
          throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
        }

        const contentType =
          isXmlOrSitemap && body.trimStart().startsWith("<")
            ? "application/xml; charset=utf-8"
            : hydratedHtmlBody
              ? "text/html; charset=utf-8"
              : markdownBody
                ? "text/markdown; charset=utf-8"
                : "text/html; charset=utf-8";

        return {
          status: statusCode,
          finalUrl,
          etag: null,
          lastModified: null,
          contentType,
          body,
          notModified: statusCode === 304,
          tierUsed: "context_dev",
          markdown: markdownBody || undefined,
          contextChanges,
          contextMetadata:
            Object.keys(metadataRoot).length > 0
              ? (metadataRoot as ContextDevScrapeMetadata)
              : null,
          ...(responseHeaders ? { responseHeaders } : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
