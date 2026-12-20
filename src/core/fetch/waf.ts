import { decodeHtmlText } from "../parse/entities.js";
import { countWords, stripHtmlToText } from "../parse/html-extract.js";
import { isSameRegistrableDomain } from "../parse/url.js";

export const CAPTURED_RESPONSE_HEADERS = [
  "server",
  "cf-mitigated",
  "cf-ray",
  "x-amzn-waf-action",
  "x-vercel-mitigated",
  "x-datadome",
  "x-datadome-cid",
  "x-dd-b",
  "x-iinfo",
  "x-cdn",
  "x-sucuri-id",
  "x-sucuri-block",
  "x-px-blocked",
  "x-sg-captcha",
  "retry-after",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "www-authenticate",
] as const;

const CAPTURED_HEADER_SET = new Set<string>(CAPTURED_RESPONSE_HEADERS);
const MAX_CAPTURED_HEADER_VALUE_LENGTH = 256;

export type BlockCategory =
  | "none"
  | "rate_limit"
  | "js_challenge"
  | "captcha"
  | "waf_block"
  | "pow_gate"
  | "storefront_lockout"
  | "geo_block"
  | "waiting_room"
  | "auth_required";

export type BlockVendor =
  | "cloudflare"
  | "akamai"
  | "datadome"
  | "perimeterx"
  | "sucuri"
  | "aws_waf"
  | "imperva"
  | "vercel"
  | "wordfence"
  | "siteground"
  | "imunify360"
  | "ddos_guard"
  | "kasada"
  | "anubis"
  | "shopify"
  | "queue_it"
  | null;

export interface BlockClassification {
  blocked: boolean;
  category: BlockCategory;
  vendor: BlockVendor;
  escalatable: boolean;
  retryAfterMs: number | null;
  signals: string[];
}

export interface ClassifyBlockOptions {
  requestedUrl?: string;
  expectedContentType?: "html" | "json" | "xml";
  nowMs?: number;
}

export interface BlockClassifiableResponse {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
  responseHeaders?: Record<string, string>;
  etag?: string | null;
  lastModified?: string | null;
  notModified?: boolean;
  tierUsed?: string;
}

/**
 * Extracts a compact, lowercased allowlist of WAF, security, and rate-limit response headers.
 * Returns `undefined` when none of the allowlisted headers are present.
 */
export function extractCapturedResponseHeaders(
  rawHeaders:
    | Headers
    | Record<string, string>
    | ReadonlyArray<{ name?: string; value?: string }>
    | null
    | undefined
): Record<string, string> | undefined {
  if (!rawHeaders) return undefined;

  const captured: Record<string, string> = {};
  let found = false;

  const recordHeader = (rawName: string | undefined, rawValue: unknown) => {
    if (!rawName || typeof rawValue !== "string") return;
    const key = rawName.trim().toLowerCase();
    if (!CAPTURED_HEADER_SET.has(key)) return;
    const value = rawValue.trim();
    if (!value) return;
    captured[key] =
      value.length > MAX_CAPTURED_HEADER_VALUE_LENGTH
        ? value.slice(0, MAX_CAPTURED_HEADER_VALUE_LENGTH)
        : value;
    found = true;
  };

  if (typeof Headers !== "undefined" && rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, name) => {
      recordHeader(name, value);
    });
  } else if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      if (entry && typeof entry === "object") {
        recordHeader(entry.name, entry.value);
      }
    }
  } else if (typeof rawHeaders === "object") {
    for (const [name, value] of Object.entries(rawHeaders)) {
      recordHeader(name, value);
    }
  }

  return found ? captured : undefined;
}

const HTTP_DATE_ALPHA_TOKEN_RE =
  /\b(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i;

/**
 * Parses an HTTP `Retry-After` header value (delta-seconds or HTTP-date) into milliseconds.
 * Past HTTP-dates clamp to `0`. Invalid or negative values return `null`.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs = Date.now(),
  maxMs?: number
): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  let ms: number;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    ms = seconds * 1000;
  } else {
    if (!HTTP_DATE_ALPHA_TOKEN_RE.test(trimmed)) return null;
    const parsedDate = Date.parse(trimmed);
    if (!Number.isFinite(parsedDate)) return null;
    ms = Math.max(0, parsedDate - nowMs);
  }

  if (!Number.isFinite(ms)) return null;
  if (maxMs !== undefined && Number.isFinite(maxMs) && maxMs >= 0) {
    return Math.min(ms, maxMs);
  }
  return ms;
}

function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return Object.create(null) as Record<string, string>;
  const normalized = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") {
      normalized[k.toLowerCase()] = v.trim();
    }
  }
  return normalized;
}

function inferVendorFromHeaders(headers: Record<string, string>): BlockVendor {
  const server = (headers.server ?? "").toLowerCase();
  if (headers["cf-mitigated"] || headers["cf-ray"] || server.includes("cloudflare")) {
    return "cloudflare";
  }
  if (headers["x-amzn-waf-action"]) return "aws_waf";
  if (headers["x-vercel-mitigated"]) return "vercel";
  if (headers["x-datadome"] || headers["x-datadome-cid"] || headers["x-dd-b"]) {
    return "datadome";
  }
  if (headers["x-sucuri-id"] || headers["x-sucuri-block"] || server.includes("sucuri")) {
    return "sucuri";
  }
  if (headers["x-sg-captcha"]) return "siteground";
  if (headers["x-px-blocked"]) return "perimeterx";
  if (headers["x-iinfo"] || (headers["x-cdn"] ?? "").toLowerCase().includes("imperva")) {
    return "imperva";
  }
  if (server.includes("akamaighost") || server.includes("akamai")) return "akamai";
  if (server.includes("ddos-guard")) return "ddos_guard";
  if (server.includes("imunify360")) return "imunify360";
  return null;
}

const SHOPIFY_PASSWORD_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?password\/?$/i;

function isShopifyPasswordLockout(
  res: BlockClassifiableResponse,
  sample: string,
  tail: string
): boolean {
  if (sample.includes("storefront_password") || tail.includes("storefront_password")) {
    const check = tail ? `${sample}\n${tail}` : sample;
    if (/name=["']form_type["'][^>]*value=["']storefront_password["']/i.test(check)) {
      return true;
    }
    if (/value=["']storefront_password["'][^>]*name=["']form_type["']/i.test(check)) {
      return true;
    }
  }

  let pathname = "";
  let hostname = "";
  try {
    const parsed = new URL(res.finalUrl);
    pathname = parsed.pathname;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }

  if (!SHOPIFY_PASSWORD_PATH_RE.test(pathname)) {
    return false;
  }

  if (hostname.endsWith(".myshopify.com")) {
    return true;
  }

  const combined = tail ? `${sample}\n${tail}` : sample;
  return (
    /cdn\.shopify\.com|shopify\.theme|shopify-section|shopify-features|storefront_password/i.test(
      combined
    ) || /<form\b[^>]*action=["'][^"']*\/password["']/i.test(combined)
  );
}

/**
 * Returns true when an HTTP response represents a permanent storefront lockout
 * (e.g. a Shopify `/password` gate) that cannot be bypassed by browser rendering or proxy escalation.
 */
export function isStorefrontLockoutResponse(res: BlockClassifiableResponse): boolean {
  const sample = res.body.slice(0, 16_000);
  const tail = res.body.length > 16_000 ? res.body.slice(-8_000) : "";
  return isShopifyPasswordLockout(res, sample, tail);
}

function isQueueItWaitingRoom(
  res: BlockClassifiableResponse,
  sample: string,
  isSmallBody: boolean
): boolean {
  try {
    const host = new URL(res.finalUrl).hostname.toLowerCase().replace(/\.+$/, "");
    if (host === "queue-it.net" || host.endsWith(".queue-it.net")) {
      return true;
    }
  } catch {
    // ignore invalid finalUrl
  }
  if (
    isSmallBody &&
    /queue-it\.net/i.test(sample) &&
    /(?:waiting\s*room|you\s+are\s+in\s+line|your\s+number\s+in\s+line|queue-it-softblock)/i.test(
      sample
    )
  ) {
    return true;
  }
  return false;
}

function isHtmlContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return !lower || lower.includes("text/html") || lower.includes("application/xhtml+xml");
}

function extractTitleTag(sample: string): string | null {
  const match = sample.match(/<title\b[^>]*>([\s\S]{0,300}?)<\/title>/i);
  if (!match?.[1]) return null;
  return decodeHtmlText(match[1]) || null;
}

function extractMetaRefreshTarget(sample: string): string | null {
  const match =
    sample.match(
      /<meta\b[^>]{0,200}\bhttp-equiv=["']?refresh["']?[^>]{0,200}\bcontent=(?:"([^"]{0,500})"|'([^']{0,500})')/i
    ) ??
    sample.match(
      /<meta\b[^>]{0,200}\bcontent=(?:"([^"]{0,500})"|'([^']{0,500})')[^>]{0,200}\bhttp-equiv=["']?refresh["']?/i
    );
  const content = match?.[1] ?? match?.[2];
  if (!content) return null;
  const urlMatch = content.match(/\burl\s*=\s*['"]?([^\s;'"]+)/i);
  return urlMatch?.[1] ?? null;
}

function hasSubstantiveJsonLd(body: string): boolean {
  return body.includes("@type") && SUBSTANTIVE_JSONLD_TYPE_RE.test(body);
}

const SUBSTANTIVE_JSONLD_TYPE_RE =
  /"@type"\s*:\s*(?:\[[^\]]{0,120})?"(?:https?:\/\/(?:www\.)?schema\.org\/)?(?:Product|MusicAlbum|MusicRelease|Article|BlogPosting|NewsArticle)"/i;

const GENERIC_BLOCK_TITLE_RE =
  /^\s*(?:Access Denied|Attention Required!?|Bot Verification|Security Check|Verify you are human|Request Blocked)\s*$/i;

const REDIRECT_BLOCK_PATH_RE =
  /^\/(?:captcha|challenge|bot[-_]?check|blocked|access[-_]?denied|geo[-_]?block(?:ed)?|sorry)\/?$/i;

const META_REFRESH_CHALLENGE_RE =
  /(?:sgcaptcha|captcha|challenge|bot[-_]?check|cdn-cgi\/l\/chk|__cf_chl|_Incapsula_Resource|queue-it\.net)/i;

function makeResult(
  category: BlockCategory,
  vendor: BlockVendor,
  escalatable: boolean,
  retryAfterMs: number | null,
  signals: string[]
): BlockClassification {
  return {
    blocked: category !== "none",
    category,
    vendor,
    escalatable,
    retryAfterMs,
    signals,
  };
}

/**
 * Classifies an HTTP response for WAF blocks, JS challenges, CAPTCHAs, PoW gates,
 * rate limits, storefront lockouts, waiting rooms, geo/auth blocks, and content-type mismatches.
 */
export function classifyBlockResponse(
  res: BlockClassifiableResponse,
  options: ClassifyBlockOptions = {}
): BlockClassification {
  const headers = normalizeHeaders(res.responseHeaders);
  const retryAfterMs = parseRetryAfterMs(headers["retry-after"], options.nowMs);
  const sample = res.body.slice(0, 16_000);
  const tail = res.body.length > 16_000 ? res.body.slice(-8_000) : "";
  const isSmallBody = res.body.length <= 65_536;
  const isHtmlLike = isHtmlContentType(res.contentType);

  // 1. Shopify /password storefront lockout (permanent, non-escalatable)
  if (isShopifyPasswordLockout(res, sample, tail)) {
    return makeResult("storefront_lockout", "shopify", false, retryAfterMs, [
      "shopify_password_lockout",
    ]);
  }

  // 2. Queue-it waiting room (non-escalatable)
  if (isQueueItWaitingRoom(res, sample, isSmallBody)) {
    return makeResult("waiting_room", "queue_it", false, retryAfterMs, ["queue_it_waiting_room"]);
  }

  // 3. Explicit WAF / challenge response headers (high confidence even on HTTP 200/202)
  const cfMitigated = (headers["cf-mitigated"] ?? "").toLowerCase();
  if (cfMitigated.includes("challenge")) {
    return makeResult("js_challenge", "cloudflare", true, retryAfterMs, ["header:cf-mitigated"]);
  }

  const awsWafAction = (headers["x-amzn-waf-action"] ?? "").toLowerCase();
  if (awsWafAction === "captcha") {
    return makeResult("captcha", "aws_waf", true, retryAfterMs, ["header:x-amzn-waf-action"]);
  }
  if (awsWafAction === "challenge") {
    return makeResult("js_challenge", "aws_waf", true, retryAfterMs, ["header:x-amzn-waf-action"]);
  }

  const vercelMitigated = (headers["x-vercel-mitigated"] ?? "").toLowerCase();
  if (vercelMitigated === "challenge") {
    return makeResult("js_challenge", "vercel", true, retryAfterMs, ["header:x-vercel-mitigated"]);
  }
  if (vercelMitigated === "deny") {
    return makeResult("waf_block", "vercel", true, retryAfterMs, ["header:x-vercel-mitigated"]);
  }

  if (headers["x-sg-captcha"]) {
    return makeResult("captcha", "siteground", true, retryAfterMs, ["header:x-sg-captcha"]);
  }

  const pxBlocked = (headers["x-px-blocked"] ?? "").toLowerCase();
  if (pxBlocked && pxBlocked !== "0" && pxBlocked !== "false") {
    return makeResult("waf_block", "perimeterx", true, retryAfterMs, ["header:x-px-blocked"]);
  }

  if (headers["x-dd-b"]) {
    return makeResult("captcha", "datadome", true, retryAfterMs, ["header:x-dd-b"]);
  }

  if (headers["x-sucuri-block"]) {
    return makeResult("waf_block", "sucuri", true, retryAfterMs, ["header:x-sucuri-block"]);
  }

  // 4. Non-escalatable auth / geo statuses
  const headerVendor = inferVendorFromHeaders(headers);
  if (res.status === 401) {
    return makeResult("auth_required", headerVendor, false, retryAfterMs, ["status:401"]);
  }
  if (res.status === 451) {
    return makeResult("geo_block", headerVendor, false, retryAfterMs, ["status:451"]);
  }

  // 5. Vendor body signatures
  // Cloudflare
  if (
    sample.includes("_cf_chl_opt") ||
    sample.includes("/cdn-cgi/challenge-platform/") ||
    (/<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(sample) &&
      /(?:cloudflare|challenge-platform|cf-browser-verification|Enable JavaScript and cookies|Checking your browser|Verify you are human)/i.test(
        sample
      ))
  ) {
    return makeResult("js_challenge", "cloudflare", true, retryAfterMs, ["cloudflare_challenge"]);
  }
  if (
    sample.includes("Attention Required! | Cloudflare") ||
    (sample.includes("cf-error-details") && /(?:Error\s+(?:1010|1020)|Access denied)/i.test(sample))
  ) {
    return makeResult("waf_block", "cloudflare", true, retryAfterMs, ["cloudflare_block"]);
  }
  if (
    sample.includes("cf-error-details") &&
    /(?:Error\s+1015|You are being rate limited)/i.test(sample)
  ) {
    return makeResult("rate_limit", "cloudflare", true, retryAfterMs, ["cloudflare_rate_limit"]);
  }

  // AWS WAF
  if (sample.includes("captcha.awswaf.com") || sample.includes("aws-waf-captcha")) {
    return makeResult("captcha", "aws_waf", true, retryAfterMs, ["aws_waf_captcha"]);
  }
  if (
    sample.includes("edge.sdk.awswaf.com") ||
    sample.includes("AwsWafIntegration") ||
    sample.includes("window.gokuProps")
  ) {
    return makeResult("js_challenge", "aws_waf", true, retryAfterMs, ["aws_waf_challenge"]);
  }

  // Imperva / Incapsula
  if (sample.includes("/_Incapsula_Resource")) {
    return makeResult("js_challenge", "imperva", true, retryAfterMs, ["imperva_resource"]);
  }
  if (sample.includes("Incapsula incident ID")) {
    return makeResult("waf_block", "imperva", true, retryAfterMs, ["imperva_incident"]);
  }

  // Vercel Security Checkpoint
  if (
    /<title>\s*Vercel Security Checkpoint\s*<\/title>/i.test(sample) ||
    sample.includes("/_vercel/security-checkpoint")
  ) {
    return makeResult("js_challenge", "vercel", true, retryAfterMs, ["vercel_checkpoint"]);
  }

  // Akamai Bot Manager / EdgeSuite
  if (sample.includes("/_sec/cp_challenge/")) {
    return makeResult("js_challenge", "akamai", true, retryAfterMs, ["akamai_challenge"]);
  }
  if (
    /<title>\s*Access Denied\s*<\/title>/i.test(sample) &&
    (/Reference(?:&#32;|\s)+#[0-9a-f.]+/i.test(sample) ||
      (/You don't have permission to access/i.test(sample) &&
        /(?:edgesuite\.net|akamai)/i.test(sample)))
  ) {
    return makeResult("waf_block", "akamai", true, retryAfterMs, ["akamai_access_denied"]);
  }

  // DataDome (strict: must NOT false-positive on passive js.datadome.co/tags.js + reCAPTCHA/hCaptcha)
  if (sample.includes("captcha-delivery.com")) {
    return makeResult("captcha", "datadome", true, retryAfterMs, ["datadome_captcha_delivery"]);
  }
  if (
    /\bdatadome\b/i.test(sample) &&
    (/(?:access\s+blocked|please\s+enable\s+js|datadome[^<]{0,80}interstitial|interstitial[^<]{0,80}datadome|captcha-delivery\.com\/interstitial)/i.test(
      sample
    ) ||
      /<title>[^<]*(?:access\s+denied|you\s+have\s+been\s+blocked|datadome)[^<]*<\/title>/i.test(
        sample
      ) ||
      /\bdd\s*=\s*\{[^}]{0,400}["']rt["']\s*:\s*["'][ci]["']/i.test(sample))
  ) {
    const isCaptchaMode = /\bdd\s*=\s*\{[^}]{0,400}["']rt["']\s*:\s*["']c["']/i.test(sample);
    return makeResult(isCaptchaMode ? "captcha" : "js_challenge", "datadome", true, retryAfterMs, [
      "datadome_interstitial",
    ]);
  }

  // Sucuri CloudProxy / Website Firewall
  if (
    sample.includes("cloudproxy@sucuri.net") ||
    /Sucuri WebSite Firewall\s*[-–—]\s*Access Denied|Access Denied\s*[-–—]\s*Sucuri Website Firewall/i.test(
      sample
    ) ||
    /<title>[^<]*Sucuri WebSite Firewall[^<]*<\/title>/i.test(sample)
  ) {
    return makeResult("waf_block", "sucuri", true, retryAfterMs, ["sucuri_firewall"]);
  }

  // PerimeterX / HUMAN Security
  if (
    sample.includes("captcha.px-cdn.net") ||
    sample.includes("captcha.px-cloud.net") ||
    /\b(?:id|class)=["'][^"']*px-captcha[^"']*["']/i.test(sample) ||
    (/<title>\s*Access to this page has been denied\.?\s*<\/title>/i.test(sample) &&
      /(?:perimeterx|_px|px-captcha|human\s*security|press\s*(?:&amp;|&|and)\s*hold)/i.test(sample))
  ) {
    return makeResult("captcha", "perimeterx", true, retryAfterMs, ["perimeterx_captcha"]);
  }

  // Wordfence
  if (
    sample.includes("Generated by Wordfence") ||
    tail.includes("Generated by Wordfence") ||
    sample.includes("Your access to this site has been limited by the site owner")
  ) {
    return makeResult("waf_block", "wordfence", true, retryAfterMs, ["wordfence_block"]);
  }

  // SiteGround sgcaptcha
  if (
    sample.includes("/.well-known/sgcaptcha/") ||
    (isSmallBody && /\bsgcaptcha\b/i.test(sample))
  ) {
    return makeResult("captcha", "siteground", true, retryAfterMs, ["siteground_sgcaptcha"]);
  }

  // Imunify360
  if (
    sample.includes("You have been blocked by Imunify360") ||
    sample.includes("imunify360-webshield") ||
    sample.includes("webshield-captcha") ||
    ((headers.server ?? "").toLowerCase().includes("imunify360") && res.status >= 400)
  ) {
    return makeResult("waf_block", "imunify360", true, retryAfterMs, ["imunify360_block"]);
  }

  // Anubis / PoW gates (non-escalatable)
  if (
    sample.includes("/.within.website/x/cmd/anubis/") ||
    /\bid=["']anubis_challenge["']/i.test(sample) ||
    (isSmallBody &&
      /<title>[^<]*Making sure you(?:'|&#39;|&rsquo;)re not a bot[^<]*<\/title>/i.test(sample))
  ) {
    return makeResult("pow_gate", "anubis", false, retryAfterMs, ["anubis_pow_gate"]);
  }

  // DDoS-Guard
  if (
    sample.includes("check.ddos-guard.net") ||
    (isSmallBody && /<title>\s*DDoS-Guard\s*<\/title>/i.test(sample))
  ) {
    return makeResult("js_challenge", "ddos_guard", true, retryAfterMs, ["ddos_guard_challenge"]);
  }

  // Kasada
  if (
    sample.includes("/149e9513-01fa-4fb0-aad4-566afd725d1b/") ||
    (isSmallBody && res.status === 429 && sample.includes("KPSDK"))
  ) {
    return makeResult("js_challenge", "kasada", true, retryAfterMs, ["kasada_challenge"]);
  }

  // 6. Generic blocked HTTP statuses
  if (res.status === 429) {
    return makeResult("rate_limit", headerVendor, true, retryAfterMs, ["status:429"]);
  }
  if (res.status === 403) {
    return makeResult("waf_block", headerVendor, true, retryAfterMs, ["status:403"]);
  }
  if (res.status === 503) {
    return makeResult(
      retryAfterMs !== null ? "rate_limit" : "waf_block",
      headerVendor,
      true,
      retryAfterMs,
      ["status:503"]
    );
  }
  if (res.status === 406) {
    return makeResult("waf_block", headerVendor, true, retryAfterMs, ["status:406"]);
  }

  // 7. Meta-refresh challenge redirect on HTTP 200
  if (res.status === 200 && isHtmlLike && isSmallBody) {
    const refreshTarget = extractMetaRefreshTarget(sample);
    if (refreshTarget && META_REFRESH_CHALLENGE_RE.test(refreshTarget)) {
      if (/queue-it\.net/i.test(refreshTarget)) {
        return makeResult("waiting_room", "queue_it", false, retryAfterMs, [
          "meta_refresh_queue_it",
        ]);
      }
      return makeResult("js_challenge", headerVendor, true, retryAfterMs, [
        "meta_refresh_challenge",
      ]);
    }
  }

  // 8. Expected-vs-actual Content-Type mismatch (HTML returned when JSON/XML was requested)
  if (
    res.status === 200 &&
    (options.expectedContentType === "json" || options.expectedContentType === "xml") &&
    isHtmlContentType(res.contentType) &&
    res.contentType.trim() !== ""
  ) {
    const trimmedStart = res.body.trimStart();
    if (trimmedStart.startsWith("<")) {
      const looksLikeXml =
        options.expectedContentType === "xml" &&
        /^(?:<\?xml\b|<(?:\w+:)?(?:urlset|sitemapindex|rss|feed)\b)/i.test(trimmedStart);
      if (!looksLikeXml) {
        return makeResult("waf_block", headerVendor, true, retryAfterMs, ["content_type_mismatch"]);
      }
    }
  }

  // 9. Redirect-to-block path heuristic
  if (options.requestedUrl) {
    try {
      const reqPath = new URL(options.requestedUrl).pathname;
      const finalPath = new URL(res.finalUrl).pathname;
      if (reqPath !== finalPath && REDIRECT_BLOCK_PATH_RE.test(finalPath)) {
        const isGeo = /^\/geo[-_]?block/i.test(finalPath);
        return makeResult(isGeo ? "geo_block" : "waf_block", headerVendor, !isGeo, retryAfterMs, [
          "redirect_block_path",
        ]);
      }
    } catch {
      // ignore invalid URLs
    }
  }

  // 10. Generic low-word-count challenge interstitial on HTTP 200
  if (res.status === 200 && isHtmlLike && isSmallBody) {
    const title = extractTitleTag(sample);
    if (title && GENERIC_BLOCK_TITLE_RE.test(title) && !hasSubstantiveJsonLd(res.body)) {
      const words = countWords(stripHtmlToText(res.body));
      if (words < 100) {
        return makeResult("waf_block", headerVendor, true, retryAfterMs, [
          "generic_block_interstitial",
        ]);
      }
    }
  }

  return makeResult("none", null, false, retryAfterMs, []);
}

/**
 * Returns true when an HTTP response indicates a bot block, rate limit, storefront lockout,
 * or WAF/anti-bot challenge (Cloudflare, AWS WAF, Imperva, Vercel, Shopify `/password`, Akamai,
 * DataDome, Sucuri, PerimeterX, Wordfence, SiteGround, Imunify360, Anubis, DDoS-Guard, Kasada, Queue-it).
 */
export function isChallengeOrBlockedResponse(res: BlockClassifiableResponse): boolean {
  return classifyBlockResponse(res).blocked;
}

const LOCALE_PREFIX_PATH_RE = /^\/[a-z]{2}(?:-[a-z]{2,4})?\/?$/i;
const EXPLICIT_404_PATH_RE =
  /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?(?:404|not[-_]?found|page[-_]?not[-_]?found|error[-_]?404)(?:\.html?)?\/?$/i;
const GENERIC_CATALOG_ROOT_PATH_RE =
  /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?(?:collections(?:\/all)?|shop|store|catalog|products)?\/?$/i;

const SOFT_404_TITLE_RE =
  /(?:^\s*404\b|\b404\s*[-–—|:]\s*(?:page\s+)?not\s+found\b|\b(?:page|product|item)\s+not\s+found\b|\bitem\s+no\s+longer\s+available\b|^\s*not\s+found\s*[-–—|:]|\berror\s+404\b)/i;

const SOFT_404_H1_RE =
  /(?:^\s*(?:error\s+)?404\b|^\s*(?:oops!?\s*)?(?:page|product|item)\s+not\s+found\b|^\s*sorry,\s+this\s+(?:product|item|page)\s+is\s+(?:no\s+longer\s+available|not\s+found))/i;

/**
 * Detects HTTP 404/410 responses, discontinued-product redirects to homepages or generic
 * catalog roots, and HTTP 200 soft-404 HTML pages.
 */
export function isSoftNotFoundResponse(
  res: BlockClassifiableResponse,
  options: { requestedUrl?: string } = {}
): boolean {
  if (res.status === 404 || res.status === 410) {
    return true;
  }
  if (res.status < 200 || res.status >= 300) {
    return false;
  }
  if (classifyBlockResponse(res, options).blocked) {
    return false;
  }

  if (options.requestedUrl) {
    try {
      const reqUrl = new URL(options.requestedUrl);
      const finalUrl = new URL(res.finalUrl);
      const reqPath = reqUrl.pathname.replace(/\/+$/, "") || "/";
      const finalPath = finalUrl.pathname.replace(/\/+$/, "") || "/";

      if (EXPLICIT_404_PATH_RE.test(finalPath) && !EXPLICIT_404_PATH_RE.test(reqPath)) {
        return true;
      }

      const reqIsDetail =
        reqPath !== "/" &&
        !LOCALE_PREFIX_PATH_RE.test(reqPath) &&
        !GENERIC_CATALOG_ROOT_PATH_RE.test(reqPath);
      const finalIsRootOrCatalog = GENERIC_CATALOG_ROOT_PATH_RE.test(finalPath);

      if (
        reqIsDetail &&
        finalIsRootOrCatalog &&
        !finalUrl.search &&
        isSameRegistrableDomain(finalUrl.toString(), reqUrl.toString())
      ) {
        return true;
      }
    } catch {
      // ignore invalid URLs
    }
  }

  if (!isHtmlContentType(res.contentType) || !res.body) {
    return false;
  }
  if (hasSubstantiveJsonLd(res.body)) {
    return false;
  }

  const sample = res.body.slice(0, 16_000);
  const title = extractTitleTag(sample);
  if (title && SOFT_404_TITLE_RE.test(title)) {
    return true;
  }

  const h1Match = res.body.slice(0, 65_536).match(/<h1\b[^>]*>([\s\S]{0,300}?)<\/h1>/i);
  if (h1Match?.[1]) {
    const h1Text = decodeHtmlText(stripHtmlToText(h1Match[1]));
    if (h1Text && SOFT_404_H1_RE.test(h1Text)) {
      const words = countWords(stripHtmlToText(res.body));
      if (words < 200) {
        return true;
      }
    }
  }

  return false;
}
