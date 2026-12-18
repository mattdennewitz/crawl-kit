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
] as const;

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

  const trackingParams = options.trackingParams ?? DEFAULT_TRACKING_PARAMS;
  const trackingLower = new Set(trackingParams.map((p) => p.toLowerCase()));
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
