const MAX_ETAG_HEADER_LENGTH = 512;
const MAX_LAST_MODIFIED_HEADER_LENGTH = 128;
const MAX_CLOCK_SKEW_MS = 60_000;
// Reject ASCII control chars (0x00-0x1F, 0x7F) and non-ASCII bytes so Headers/fetch
// never throw ByteString errors or risk header injection.
const INVALID_HEADER_CHARS_RE = /[^\x20-\x7e]/;

const HTTP_DATE_ALPHA_TOKEN_RE =
  /\b(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i;

export interface ConditionalRequestHeadersInput {
  etag?: string | null;
  lastModified?: string | null;
  validatedAt?: string | Date | null;
  maxAgeMs?: number;
  nowMs?: number;
}

/**
 * Validates and trims a raw HTTP cache-validator header value, rejecting
 * non-ASCII characters, ASCII control characters, and overly long strings.
 */
export function sanitizeHttpValidatorHeader(
  value: string | null | undefined,
  maxLength = MAX_ETAG_HEADER_LENGTH
): string | null {
  if (typeof value !== "string") return null;
  if (!Number.isFinite(maxLength) || maxLength <= 0) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  if (INVALID_HEADER_CHARS_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Sanitizes an HTTP `ETag` header value for safe reuse in `If-None-Match`,
 * rejecting wildcards (`*`), control characters, and oversized strings.
 */
export function sanitizeEtagHeader(value: string | null | undefined): string | null {
  const sanitized = sanitizeHttpValidatorHeader(value, MAX_ETAG_HEADER_LENGTH);
  if (!sanitized || sanitized === "*") return null;
  return sanitized;
}

/**
 * Sanitizes an HTTP `Last-Modified` header value for safe reuse in `If-Modified-Since`,
 * verifying it is a valid HTTP date rather than a bare number or arbitrary string.
 */
export function sanitizeLastModifiedHeader(value: string | null | undefined): string | null {
  const sanitized = sanitizeHttpValidatorHeader(value, MAX_LAST_MODIFIED_HEADER_LENGTH);
  if (!sanitized) return null;
  if (!HTTP_DATE_ALPHA_TOKEN_RE.test(sanitized)) return null;
  if (!Number.isFinite(Date.parse(sanitized))) return null;
  return sanitized;
}

/**
 * Returns true when `validatedAt` falls within `maxAgeMs` of `nowMs` (allowing up to 60s
 * of forward clock skew), enabling periodic unconditional full revalidation so stale origin
 * caches self-heal automatically.
 */
export function isValidatorWithinMaxAge(
  validatedAt: string | Date | null | undefined,
  maxAgeMs: number,
  nowMs = Date.now()
): boolean {
  if (!validatedAt || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return false;
  const validatedMs =
    validatedAt instanceof Date ? validatedAt.getTime() : Date.parse(String(validatedAt));
  if (!Number.isFinite(validatedMs)) return false;
  if (validatedMs > nowMs + MAX_CLOCK_SKEW_MS) return false;
  return nowMs - validatedMs <= maxAgeMs;
}

/**
 * Builds sanitized `If-None-Match` and/or `If-Modified-Since` request headers when valid
 * validators exist and (if `maxAgeMs` is provided) `validatedAt` is still fresh.
 */
export function buildConditionalRequestHeaders(
  input: ConditionalRequestHeadersInput
): Record<string, string> | undefined {
  const etag = sanitizeEtagHeader(input.etag);
  const lastModified = sanitizeLastModifiedHeader(input.lastModified);
  if (!etag && !lastModified) return undefined;

  if (
    input.maxAgeMs !== undefined &&
    !isValidatorWithinMaxAge(input.validatedAt, input.maxAgeMs, input.nowMs)
  ) {
    return undefined;
  }

  const headers: Record<string, string> = {};
  if (etag) headers["If-None-Match"] = etag;
  if (lastModified) headers["If-Modified-Since"] = lastModified;
  return headers;
}

/**
 * Strips `If-None-Match` and `If-Modified-Since` (case-insensitively) from a header map,
 * returning `undefined` when no headers remain.
 */
export function stripConditionalRequestHeaders(
  headers?: Record<string, string>
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const cleaned: Record<string, string> = {};
  let removedAny = false;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "if-none-match" || lower === "if-modified-since") {
      removedAny = true;
      continue;
    }
    cleaned[key] = value;
  }
  if (!removedAny) return headers;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function normalizeResourceUrlForValidator(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname
      .toLowerCase()
      .replace(/\.+$/, "")
      .replace(/^www\./, "");
    const port =
      (parsed.protocol === "http:" && parsed.port === "80") ||
      (parsed.protocol === "https:" && parsed.port === "443")
        ? ""
        : parsed.port;
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    const sortedParams = Array.from(parsed.searchParams.entries()).sort(([ak, av], [bk, bv]) => {
      if (ak === bk) {
        return av < bv ? -1 : av > bv ? 1 : 0;
      }
      return ak < bk ? -1 : 1;
    });
    const search = new URLSearchParams(sortedParams).toString();
    return `${host}${port ? `:${port}` : ""}${pathname}${search ? `?${search}` : ""}`;
  } catch {
    return null;
  }
}

/**
 * Verifies that a response `finalUrl` still refers to the same HTTP resource as `requestedUrl`
 * (allowing harmless http->https, apex<->www, default-port, trailing-slash, and query-param-order
 * normalization, while rejecting path redirects such as `/password` or subdomain shifts).
 */
export function isSameConditionalResourceUrl(
  requestedUrl: string,
  finalUrl: string | null | undefined
): boolean {
  if (!finalUrl) return false;
  const reqNorm = normalizeResourceUrlForValidator(requestedUrl);
  const finalNorm = normalizeResourceUrlForValidator(finalUrl);
  return Boolean(reqNorm && finalNorm && reqNorm === finalNorm);
}
