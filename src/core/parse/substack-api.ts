import { assertSafeUrl, fetchTextCapped } from "../fetch/ssrf.js";
import { decodeHtmlText } from "./entities.js";
import { stripHtmlToText } from "./html-extract.js";
import { canonicalizeArticleUrl, clampPublishedAtIso } from "./url.js";

export interface SubstackArchivePost {
  id: number;
  slug?: string;
  title: string;
  canonical_url: string;
  post_date: string;
  audience?: string;
  wordcount?: number;
  body_html?: string;
  publishedBylines?: Array<{ name?: string }>;
}

export interface SubstackPostDetail {
  slug: string;
  title: string;
  canonicalUrl: string;
  postDate: string;
  author: string | null;
  audience: string | null;
  wordcount: number | null;
  bodyHtml: string;
  isPaywalledStub: boolean;
}

export function isSubstackHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/\.+$/, "");
    return host === "substack.com" || host.endsWith(".substack.com");
  } catch {
    return false;
  }
}

export function extractSubstackPostSlug(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/^\/p\/([^/?#]+)/i);
    const raw = m?.[1];
    if (!raw) return null;
    const decoded = safeDecodeSlug(raw).trim();
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("?") ||
      decoded.includes("#")
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function buildSubstackHeaders(
  targetUrl: string,
  substackSid?: string,
  userAgent = "crawl-kit/0.2"
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": userAgent,
    Accept: "application/json",
  };
  const trimmedSid = substackSid?.trim();
  if (trimmedSid && isSubstackHost(targetUrl)) {
    headers.Cookie = `substack.sid=${trimmedSid}`;
  }
  return headers;
}

function countPlainTextWords(html: string): number {
  const stripped = stripHtmlToText(html, ["script", "style"]);
  if (!stripped) return 0;
  return stripped.split(" ").length;
}

function safeDecodeSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}

function normalizeSubstackOrigin(baseOrigin: string): string {
  return assertSafeUrl(baseOrigin).origin;
}

function encodeSafeSubstackSlug(postSlug: string): string {
  const decoded = safeDecodeSlug(postSlug).trim();
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("?") ||
    decoded.includes("#")
  ) {
    throw new Error(`Invalid Substack post slug: ${postSlug}`);
  }
  return encodeURIComponent(decoded);
}

export async function fetchSubstackArchivePage(
  baseOrigin: string,
  offset: number,
  limit = 12,
  substackSid?: string,
  userAgent?: string
): Promise<SubstackArchivePost[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(`Invalid Substack archive limit: ${limit}`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`Invalid Substack archive offset: ${offset}`);
  }

  const origin = normalizeSubstackOrigin(baseOrigin);
  const url = `${origin}/api/v1/archive?sort=new&limit=${limit}&offset=${offset}`;
  const res = await fetchTextCapped(url, {
    headers: buildSubstackHeaders(url, substackSid, userAgent),
    userAgent,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Substack archive HTTP ${res.status} for ${url}`);
  }
  const data = JSON.parse(res.body) as SubstackArchivePost[] | { posts?: SubstackArchivePost[] };
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.posts)) return data.posts;
  return [];
}

export async function fetchSubstackPost(
  baseOrigin: string,
  postSlug: string,
  substackSid?: string,
  userAgent?: string
): Promise<SubstackPostDetail | null> {
  const origin = normalizeSubstackOrigin(baseOrigin);
  const encodedSlug = encodeSafeSubstackSlug(postSlug);
  const url = `${origin}/api/v1/posts/${encodedSlug}`;
  const res = await fetchTextCapped(url, {
    headers: buildSubstackHeaders(url, substackSid, userAgent),
    userAgent,
  });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Substack post HTTP ${res.status} for ${url}`);
  }

  const parsedBody: unknown = JSON.parse(res.body);
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return null;
  }
  const raw = parsedBody as {
    slug?: string;
    title?: string;
    canonical_url?: string;
    post_date?: string;
    audience?: string;
    wordcount?: number;
    body_html?: string;
    publishedBylines?: Array<{ name?: string }>;
  };

  const bodyHtml = typeof raw.body_html === "string" ? raw.body_html : "";
  const fallbackCanonicalUrl = canonicalizeArticleUrl(`${origin}/p/${encodedSlug}`);
  let canonicalUrl = fallbackCanonicalUrl;
  if (raw.canonical_url) {
    try {
      const parsedCanon = new URL(raw.canonical_url);
      if (parsedCanon.protocol === "http:" || parsedCanon.protocol === "https:") {
        canonicalUrl = canonicalizeArticleUrl(raw.canonical_url);
      }
    } catch {
      canonicalUrl = fallbackCanonicalUrl;
    }
  }
  const audience = typeof raw.audience === "string" ? raw.audience : null;
  const wordcount = typeof raw.wordcount === "number" ? raw.wordcount : null;
  const htmlWordCount = countPlainTextWords(bodyHtml);
  const isPaywalledStub =
    audience === "only_paid" && (wordcount ?? 0) > 300 && htmlWordCount < (wordcount ?? 0) * 0.6;

  const rawAuthor = raw.publishedBylines?.[0]?.name;
  return {
    slug: raw.slug || postSlug,
    title: decodeHtmlText(raw.title || "") || "Untitled",
    canonicalUrl,
    postDate: clampPublishedAtIso(raw.post_date),
    author: rawAuthor ? decodeHtmlText(rawAuthor) || null : null,
    audience,
    wordcount,
    bodyHtml,
    isPaywalledStub,
  };
}

export async function fetchSubstackPostByUrl(
  urlStr: string,
  substackSid?: string,
  userAgent?: string
): Promise<SubstackPostDetail | null> {
  const postSlug = extractSubstackPostSlug(urlStr);
  if (!postSlug) return null;
  const baseOrigin = new URL(urlStr).origin;
  return fetchSubstackPost(baseOrigin, postSlug, substackSid, userAgent);
}
