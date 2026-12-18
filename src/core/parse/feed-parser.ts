import { XMLParser } from "fast-xml-parser";
import { type DomDocument, parseHtmlDocument } from "./dom.js";
import { decodeHtmlEntities, decodeHtmlText } from "./entities.js";
import { stripHtmlToText } from "./html-extract.js";
import { canonicalizeArticleUrl, clampPublishedAtIso } from "./url.js";

export type FeedFormat = "rss" | "atom" | "json";

export interface DiscoveredFeed {
  url: string;
  type: FeedFormat;
  title?: string;
}

export interface NormalizedFeedItem {
  url: string;
  canonicalUrl: string;
  title: string;
  author: string | null;
  publishedAt: string;
  contentHtml: string;
  summaryText: string;
}

export interface ParsedFeedResult {
  format: FeedFormat;
  title: string | null;
  items: NormalizedFeedItem[];
}

let cachedXmlParser: XMLParser | null = null;

function getXmlParser(): XMLParser {
  if (!cachedXmlParser) {
    cachedXmlParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      textNodeName: "#text",
      trimValues: true,
      parseTagValue: false,
    });
  }
  return cachedXmlParser;
}

export function discoverFeedsFromHtml(
  htmlOrDoc: string | DomDocument,
  baseUrl: string
): DiscoveredFeed[] {
  const doc = typeof htmlOrDoc === "string" ? parseHtmlDocument(htmlOrDoc) : htmlOrDoc;
  const links = Array.from(doc.querySelectorAll('link[rel~="alternate"]'));
  const found: DiscoveredFeed[] = [];
  const seen = new Set<string>();

  for (const el of links) {
    const typeAttr = (el.getAttribute("type") ?? "").toLowerCase();
    const href = el.getAttribute("href");
    if (!href) continue;

    let absUrl: string;
    try {
      const u = new URL(href, baseUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      absUrl = u.toString();
    } catch {
      continue;
    }

    let format: FeedFormat | null = null;
    if (typeAttr.includes("rss+xml")) {
      format = "rss";
    } else if (typeAttr.includes("atom+xml")) {
      format = "atom";
    } else if (
      typeAttr.includes("feed+json") ||
      (typeAttr.includes("json") &&
        !typeAttr.includes("oembed") &&
        !absUrl.toLowerCase().includes("/wp-json/"))
    ) {
      format = "json";
    }

    if (!format) continue;

    if (!seen.has(absUrl)) {
      seen.add(absUrl);
      const rawTitle = el.getAttribute("title");
      found.push({
        url: absUrl,
        type: format,
        title: rawTitle ? decodeHtmlText(rawTitle) || undefined : undefined,
      });
    }
  }
  return found;
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function extractXmlText(val: unknown): string {
  if (val == null) return "";
  if (typeof val === "string" || typeof val === "number") return String(val).trim();
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj["#text"] === "string") return obj["#text"].trim();
    if (typeof obj.__cdata === "string") return obj.__cdata.trim();
  }
  return "";
}

function serializeXmlHtmlNode(val: unknown): string {
  if (val == null) return "";
  if (typeof val === "string" || typeof val === "number") return String(val);
  if (Array.isArray(val)) return val.map(serializeXmlHtmlNode).join("");
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.__cdata === "string") parts.push(obj.__cdata);
    if (typeof obj["#text"] === "string") parts.push(obj["#text"]);
    for (const [key, child] of Object.entries(obj)) {
      if (key === "#text" || key === "__cdata" || key.startsWith("@_")) continue;
      for (const item of asArray(child)) {
        const inner = serializeXmlHtmlNode(item);
        parts.push(inner ? `<${key}>${inner}</${key}>` : `<${key}/>`);
      }
    }
    return parts.join("").trim();
  }
  return "";
}

function extractRssLink(linkVal: unknown): string {
  const candidates = asArray(linkVal);
  let fallback = "";
  for (const candidate of candidates) {
    const text = decodeHtmlEntities(extractXmlText(candidate));
    if (text) {
      if (/^https?:\/\//i.test(text)) return text;
      if (!fallback) fallback = text;
      continue;
    }
    if (candidate && typeof candidate === "object") {
      const rec = candidate as Record<string, unknown>;
      const href = typeof rec["@_href"] === "string" ? decodeHtmlEntities(rec["@_href"]) : "";
      if (href && !fallback) fallback = href;
    }
  }
  return fallback;
}

function stripTags(html: string): string {
  return decodeHtmlText(stripHtmlToText(html, ["script", "style"]));
}

function extractRssGuidPermalink(guid: unknown): string {
  if (!guid) return "";
  if (typeof guid === "object") {
    const rec = guid as Record<string, unknown>;
    const isPermaLink = rec["@_isPermaLink"];
    if (typeof isPermaLink === "string" && isPermaLink.trim().toLowerCase() === "false") {
      return "";
    }
  }
  const text = decodeHtmlEntities(extractXmlText(guid));
  if (!/^https?:\/\//i.test(text)) {
    return "";
  }
  return text;
}

function safeIsoDate(input: unknown, referenceNow: Date): string {
  const str = extractXmlText(input);
  if (!str) return referenceNow.toISOString();
  return clampPublishedAtIso(str, referenceNow);
}

function tryResolveHttpUrl(raw: string, baseUrl: string): string | null {
  try {
    const u = new URL(raw, baseUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function resolveAtomLink(linkVal: unknown, baseUrl: string): string | null {
  const links = asArray(linkVal);
  let fallback: string | null = null;
  for (const l of links) {
    if (typeof l === "string") {
      if (!fallback) {
        fallback = tryResolveHttpUrl(decodeHtmlEntities(l), baseUrl);
      }
      continue;
    }
    if (l && typeof l === "object") {
      const rec = l as Record<string, unknown>;
      const rawHref = typeof rec["@_href"] === "string" ? rec["@_href"] : null;
      const href = rawHref ? decodeHtmlEntities(rawHref) : null;
      const rel = typeof rec["@_rel"] === "string" ? rec["@_rel"] : "alternate";
      if (!href) continue;
      const resolved = tryResolveHttpUrl(href, baseUrl);
      if (!resolved) continue;
      if (rel === "alternate") {
        return resolved;
      }
      if (!fallback) fallback = resolved;
    }
  }
  return fallback;
}

export function parseFeed(
  rawBody: string,
  feedUrl: string,
  options?: { now?: Date }
): ParsedFeedResult {
  const trimmed = rawBody.trim();
  const referenceNow = options?.now ?? new Date();

  // JSON Feed 1.x
  if (trimmed.startsWith("{")) {
    const json = JSON.parse(trimmed) as {
      title?: string;
      items?: Array<{
        url?: string;
        external_url?: string;
        id?: string;
        title?: string;
        date_published?: string;
        date_modified?: string;
        content_html?: string;
        content_text?: string;
        summary?: string;
        author?: { name?: string };
        authors?: Array<{ name?: string }>;
      }>;
    };

    if (!json || typeof json !== "object" || !Array.isArray(json.items)) {
      throw new Error(`Unsupported or unrecognized feed format from ${feedUrl}`);
    }

    const items: NormalizedFeedItem[] = [];
    for (const item of json.items) {
      if (!item || typeof item !== "object") continue;
      const primaryUrl = typeof item.url === "string" ? item.url.trim() : "";
      const externalUrl = typeof item.external_url === "string" ? item.external_url.trim() : "";
      const fallbackId =
        typeof item.id === "string" && /^https?:\/\//i.test(item.id.trim()) ? item.id.trim() : "";
      const rawUrl = primaryUrl || externalUrl || fallbackId;
      if (!rawUrl) continue;
      const abs = tryResolveHttpUrl(rawUrl, feedUrl);
      if (!abs) continue;
      let canonicalUrl: string;
      try {
        canonicalUrl = canonicalizeArticleUrl(abs);
      } catch {
        continue;
      }
      const contentHtml =
        (typeof item.content_html === "string" ? item.content_html : null) ??
        (typeof item.content_text === "string" ? item.content_text : null) ??
        (typeof item.summary === "string" ? item.summary : null) ??
        "";
      const rawAuthor = item.authors?.[0]?.name ?? item.author?.name ?? null;
      items.push({
        url: abs,
        canonicalUrl,
        title: (typeof item.title === "string" ? decodeHtmlText(item.title) : "") || "Untitled",
        author: typeof rawAuthor === "string" ? decodeHtmlText(rawAuthor) || null : null,
        publishedAt: safeIsoDate(item.date_published ?? item.date_modified, referenceNow),
        contentHtml,
        summaryText: stripTags(
          (typeof item.summary === "string" ? item.summary : null) ?? contentHtml
        ).slice(0, 500),
      });
    }
    return {
      format: "json",
      title: typeof json.title === "string" ? decodeHtmlText(json.title) || null : null,
      items,
    };
  }

  const doc = getXmlParser().parse(trimmed) as Record<string, unknown>;

  // Atom 1.0
  if (doc.feed && typeof doc.feed === "object") {
    const feed = doc.feed as Record<string, unknown>;
    const entries = asArray(feed.entry);
    const items: NormalizedFeedItem[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      try {
        const url = resolveAtomLink(e.link, feedUrl);
        if (!url) continue;
        const canonicalUrl = canonicalizeArticleUrl(url);
        const contentHtml =
          extractXmlText(e.content) ||
          serializeXmlHtmlNode(e.content) ||
          extractXmlText(e.summary) ||
          serializeXmlHtmlNode(e.summary);
        const authors = asArray(e.author)
          .map((a) =>
            a && typeof a === "object"
              ? extractXmlText((a as Record<string, unknown>).name)
              : extractXmlText(a)
          )
          .map((name) => decodeHtmlText(name))
          .filter(Boolean);
        const author = authors.length > 0 ? authors.join(", ") : null;
        items.push({
          url,
          canonicalUrl,
          title: decodeHtmlText(extractXmlText(e.title)) || "Untitled",
          author,
          publishedAt: safeIsoDate(e.published ?? e.updated, referenceNow),
          contentHtml,
          summaryText: stripTags(extractXmlText(e.summary) || contentHtml).slice(0, 500),
        });
      } catch {
        // skip malformed entry
      }
    }
    return { format: "atom", title: decodeHtmlText(extractXmlText(feed.title)) || null, items };
  }

  // RSS 2.0 or RDF/RSS 1.0
  const rssChannel =
    (doc.rss as Record<string, unknown> | undefined)?.channel ??
    (doc["rdf:RDF"] as Record<string, unknown> | undefined)?.channel;
  const rdfItems = (doc["rdf:RDF"] as Record<string, unknown> | undefined)?.item;

  if (rssChannel || rdfItems) {
    const channel = (rssChannel as Record<string, unknown> | undefined) ?? {};
    const rawItems = asArray(channel.item ?? rdfItems);
    const items: NormalizedFeedItem[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      try {
        const explicitLink = extractRssLink(item.link);
        const rawLink = explicitLink || extractRssGuidPermalink(item.guid);
        if (!rawLink) continue;
        const absLink = tryResolveHttpUrl(rawLink, feedUrl);
        if (!absLink) continue;
        const canonicalUrl = canonicalizeArticleUrl(absLink);
        const contentHtml =
          extractXmlText(item["content:encoded"]) ||
          extractXmlText(item.description) ||
          extractXmlText(item.summary);
        const rawAuthor = extractXmlText(item["dc:creator"]) || extractXmlText(item.author);
        const author = rawAuthor ? decodeHtmlText(rawAuthor) || null : null;
        items.push({
          url: absLink,
          canonicalUrl,
          title: decodeHtmlText(extractXmlText(item.title)) || "Untitled",
          author,
          publishedAt: safeIsoDate(item.pubDate ?? item["dc:date"], referenceNow),
          contentHtml,
          summaryText: stripTags(extractXmlText(item.description) || contentHtml).slice(0, 500),
        });
      } catch {
        // skip malformed item
      }
    }
    return { format: "rss", title: decodeHtmlText(extractXmlText(channel.title)) || null, items };
  }

  throw new Error(`Unsupported or unrecognized feed format from ${feedUrl}`);
}

/**
 * Determines whether an RSS/Atom/JSON feed carries full article bodies
 * or just teaser excerpts requiring full-page scraping.
 */
export function isFullContentFeed(items: NormalizedFeedItem[]): boolean {
  const sample = items.slice(0, 5);
  if (sample.length === 0) return false;

  const truncationMarkers = /\b(read more|continue reading|view full post|subscribe to read)\b/i;
  let totalWords = 0;
  let truncatedCount = 0;

  for (const item of sample) {
    const text = stripTags(item.contentHtml);
    const words = text ? text.split(/\s+/).length : 0;
    totalWords += words;
    if (truncationMarkers.test(text.slice(-180))) {
      truncatedCount++;
    }
  }

  const avgWords = totalWords / sample.length;
  return avgWords >= 180 && truncatedCount < Math.ceil(sample.length / 2);
}
