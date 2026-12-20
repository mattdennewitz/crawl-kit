export const DEFAULT_TRACKING_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "ref",
  "s",
  "r",
  "token",
  "publication_id",
  "post_id",
  "isFreemail",
  "triedRedirect",
  "action",
  "play_audio",
  "open",
  "j",
] as const;

export const ECOMMERCE_TRACKING_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "srsltid",
  "gbraid",
  "wbraid",
  "_pos",
  "_sid",
  "_ss",
  "pr_prod_strat",
  "pr_rec_id",
  "pr_rec_pid",
  "pr_ref_pid",
  "pr_seq",
  "currency",
  "country",
] as const;

const DEFAULT_TRACKING_PARAMS_SET = new Set(DEFAULT_TRACKING_PARAMS.map((p) => p.toLowerCase()));
const ECOMMERCE_TRACKING_PARAMS_SET = new Set(
  ECOMMERCE_TRACKING_PARAMS.map((p) => p.toLowerCase())
);

export interface CanonicalizeUrlOptions {
  baseUrl?: string;
  upgradeHttp?: boolean;
  stripWww?: boolean;
  trackingParams?: readonly string[];
  stripQueryOn?: (u: URL) => boolean;
}

/**
 * Normalizes a URL by upgrading HTTP to HTTPS, stripping `www.`, removing hashes
 * and known tracking parameters, sorting remaining query parameters, and trimming trailing slashes.
 */
export function canonicalizeUrl(rawUrl: string, options: CanonicalizeUrlOptions = {}): string {
  const u = options.baseUrl ? new URL(rawUrl, options.baseUrl) : new URL(rawUrl);
  if ((options.upgradeHttp ?? true) && u.protocol === "http:") {
    u.protocol = "https:";
    if (u.port === "80") {
      u.port = "";
    }
  }
  u.hostname = u.hostname.toLowerCase();
  if (options.stripWww ?? true) {
    u.hostname = u.hostname.replace(/^www\./, "");
  }
  u.hash = "";

  const trackingParams = options.trackingParams;
  const trackingLower =
    trackingParams === undefined || trackingParams === DEFAULT_TRACKING_PARAMS
      ? DEFAULT_TRACKING_PARAMS_SET
      : trackingParams === ECOMMERCE_TRACKING_PARAMS
        ? ECOMMERCE_TRACKING_PARAMS_SET
        : new Set(trackingParams.map((p) => p.toLowerCase()));
  for (const key of Array.from(u.searchParams.keys())) {
    if (trackingLower.has(key.toLowerCase())) {
      u.searchParams.delete(key);
    }
  }

  if (options.stripQueryOn?.(u)) {
    u.search = "";
  } else {
    u.searchParams.sort();
  }

  u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  return u.toString();
}

export function canonicalizeArticleUrl(rawUrl: string, baseUrl?: string): string {
  return canonicalizeUrl(rawUrl, {
    baseUrl,
    stripQueryOn: (u) =>
      u.hostname.toLowerCase().endsWith(".substack.com") && /^\/p\/[^/]+/i.test(u.pathname),
  });
}

export const MAX_FUTURE_PUBLISH_SKEW_MS = 5 * 60 * 1000;

/**
 * Clamps a parsed publication timestamp so broken future RSS/email dates
 * (e.g. timezone typos or scheduled post dates) cannot exceed `referenceNow`
 * by more than `maxSkewMs` (default 5 minutes).
 * Invalid or missing timestamps fall back to `referenceNow`.
 */
export function clampPublishedAtDate(
  input: Date | string | number | null | undefined,
  referenceNow: Date = new Date(),
  maxSkewMs: number = MAX_FUTURE_PUBLISH_SKEW_MS
): Date {
  const refMs = Number.isNaN(referenceNow.getTime()) ? Date.now() : referenceNow.getTime();
  if (input == null) return new Date(refMs);
  const parsed = input instanceof Date ? new Date(input.getTime()) : new Date(input);
  const ms = parsed.getTime();
  if (Number.isNaN(ms)) return new Date(refMs);
  if (ms > refMs + maxSkewMs) {
    return new Date(refMs);
  }
  return parsed;
}

export function clampPublishedAtIso(
  input: Date | string | number | null | undefined,
  referenceNow: Date = new Date(),
  maxSkewMs: number = MAX_FUTURE_PUBLISH_SKEW_MS
): string {
  return clampPublishedAtDate(input, referenceNow, maxSkewMs).toISOString();
}

/**
 * Resolves a raw relative or absolute URL against `baseUrl` and returns its normalized
 * string form only when the resulting scheme is `http:` or `https:`; otherwise returns `null`.
 */
export function resolveAbsoluteHttpUrl(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "me.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.nz",
  "net.nz",
  "org.nz",
  "com.br",
  "com.mx",
  "com.ar",
  "co.za",
  "co.kr",
  "co.il",
  "com.tr",
  "com.sg",
  "com.hk",
  "com.tw",
  "co.in",
  "com.cn",
  "co.id",
  "com.my",
  "com.ph",
  "com.vn",
  "com.co",
  "com.pe",
  "com.pl",
  "com.ua",
  "co.th",
]);

const MULTI_TENANT_PUBLIC_SUFFIXES = new Set([
  "myshopify.com",
  "mybigcommerce.com",
  "bigcartel.com",
  "wixsite.com",
  "squarespace.com",
  "bandcamp.com",
  "substack.com",
  "beehiiv.com",
  "buttondown.email",
  "buttondown.com",
  "wordpress.com",
  "blogspot.com",
  "tumblr.com",
  "ghost.io",
  "micro.blog",
  "github.io",
  "netlify.app",
  "pages.dev",
  "vercel.app",
  "workers.dev",
]);

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isIpLiteral(hostname: string): boolean {
  return hostname.startsWith("[") || IPV4_LITERAL_RE.test(hostname);
}

function extractRegistrableDomain(hostname: string): string {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  if (isIpLiteral(normalized)) return normalized;
  const parts = normalized.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (
    (TWO_LABEL_PUBLIC_SUFFIXES.has(lastTwo) || MULTI_TENANT_PUBLIC_SUFFIXES.has(lastTwo)) &&
    parts.length >= 3
  ) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Returns true when both URLs use `http:`/`https:` and share the same registrable domain
 * (accounting for common two-label public suffixes such as `.co.uk`, `.com.au`, and `.co.jp`,
 * as well as multi-tenant hosting suffixes such as `.myshopify.com` and `.bandcamp.com`).
 */
export function isSameRegistrableDomain(candidateUrl: string, originUrl: string): boolean {
  try {
    const candidate = new URL(candidateUrl);
    const origin = new URL(originUrl);
    if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
      return false;
    }
    if (origin.protocol !== "http:" && origin.protocol !== "https:") {
      return false;
    }
    const candHost = candidate.hostname.toLowerCase().replace(/\.+$/, "");
    const originHost = origin.hostname.toLowerCase().replace(/\.+$/, "");
    if (!candHost || !originHost) return false;
    if (candHost === originHost) return true;
    if (isIpLiteral(candHost) || isIpLiteral(originHost)) return false;
    return extractRegistrableDomain(candHost) === extractRegistrableDomain(originHost);
  } catch {
    return false;
  }
}

const NON_HTML_ASSET_EXT_RE =
  /\.(?:pdf|zip|rar|7z|gz|tar|mp3|wav|flac|ogg|m4a|mp4|mov|webm|png|jpe?g|gif|webp|svg|ico|xml|txt|csv|docx?|xlsx?|pptx?|css|js|mjs|woff2?|ttf|eot|otf)$/i;

function parseUrlSafely(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    try {
      return new URL(trimmed, "https://example.invalid");
    } catch {
      return null;
    }
  }
}

/**
 * Returns true when a URL's pathname ends in a common non-HTML asset extension
 * (images, audio/video, archives, documents, stylesheets, scripts, fonts, XML/CSV/TXT).
 */
export function isNonHtmlAssetUrl(url: string): boolean {
  const parsed = parseUrlSafely(url);
  if (!parsed) return false;
  return NON_HTML_ASSET_EXT_RE.test(parsed.pathname);
}

const NON_PRODUCT_CHILD_SITEMAP_RE =
  /(?:^|\/)(?:attachment|post|page|category|product_cat|product_tag|author|brand|yith_product_brand|news|video|blog)[_-]?sitemap(?:[_-]?\d+)?\.xml(?:\.gz)?(?:[?#]|$)|(?:^|\/)sitemap[_-](?:blogs?|pages?|collections?|categories|posts?|authors?)(?:[_-]\d+)?\.xml(?:\.gz)?(?:[?#]|$)|(?:^|\/)wp-sitemap-(?:posts-(?:post|page|attachment)|taxonomies-[^/]+|users)-\d+\.xml(?:\.gz)?(?:[?#]|$)|[?&]type=(?:categories|pages|brands|blogs?|news)\b/i;

/**
 * Returns true when a child sitemap URL lists only attachments, blog posts,
 * categories, collections, brands, authors, or static pages rather than product detail URLs.
 */
export function isNonProductChildSitemapUrl(url: string): boolean {
  return NON_PRODUCT_CHILD_SITEMAP_RE.test(url.trim());
}
