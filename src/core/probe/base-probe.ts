import type { Fetcher } from "../fetch/fetcher.js";
import { parseHtmlDocument } from "../parse/dom.js";
import { decodeHtmlText } from "../parse/entities.js";
import { discoverFeedsFromHtml } from "../parse/feed-parser.js";
import {
  countWords,
  extractHtmlTagAttribute,
  findHtmlTagEnd,
  stripHtmlToText,
  toAsciiLowerCase,
} from "../parse/html-extract.js";
import { extractMetaTags } from "../parse/microdata.js";
import { parseRobotsTxt } from "../parse/sitemap-parser.js";
import type { BaseProbeResult, PlatformHint } from "./types.js";

const SPA_ROOT_IDS = new Set(["root", "app", "__next", "__nuxt"]);

const SPA_SHELL_DROP_TAGS = [
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "title",
  "nav",
  "header",
  "footer",
] as const;

function isHtmlTagBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ">" ||
    ch === "/" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f"
  );
}

function hasTagMatching(
  lowerHtml: string,
  tagName: string,
  predicate: (tagLower: string) => boolean
): boolean {
  const needle = `<${tagName}`;
  const quoteState = { noDoubleQuote: false, noSingleQuote: false };
  let idx = 0;
  while (idx < lowerHtml.length) {
    const lt = lowerHtml.indexOf("<", idx);
    if (lt === -1) return false;
    if (lowerHtml.startsWith("<!--", lt)) {
      const commentEnd = lowerHtml.indexOf("-->", lt + 4);
      if (commentEnd === -1) return false;
      idx = commentEnd + 3;
      continue;
    }
    if (lowerHtml.startsWith(needle, lt) && isHtmlTagBoundary(lowerHtml[lt + needle.length])) {
      const end = findHtmlTagEnd(lowerHtml, lt + needle.length, quoteState);
      if (end === -1) return false;
      if (end - lt <= 4096 && predicate(lowerHtml.slice(lt, end + 1))) {
        return true;
      }
      idx = end + 1;
      continue;
    }
    const end = findHtmlTagEnd(lowerHtml, lt + 1, quoteState);
    if (end === -1) return false;
    idx = end + 1;
  }
  return false;
}

function hasGeneratorMeta(lowerHtml: string, generatorPrefix: string): boolean {
  if (!lowerHtml.includes("generator")) return false;
  return hasTagMatching(lowerHtml, "meta", (tag) => {
    if (!tag.includes("generator")) return false;
    const name = extractHtmlTagAttribute(tag, "name")?.trim();
    if (name !== "generator") return false;
    const content = extractHtmlTagAttribute(tag, "content")?.trim() ?? "";
    if (content === generatorPrefix) return true;
    if (content.startsWith(generatorPrefix)) {
      const next = content[generatorPrefix.length];
      return next !== undefined && !/[a-z0-9_]/i.test(next);
    }
    return false;
  });
}

/**
 * Fingerprints common publishing and e-commerce platforms from HTML and optional URL.
 */
export function detectPlatformFromHtml(html: string, url?: string): PlatformHint {
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
      if (host === "substack.com" || host.endsWith(".substack.com")) return "substack";
      if (host === "bandcamp.com" || host.endsWith(".bandcamp.com")) return "bandcamp";
      if (host.endsWith(".bigcartel.com")) return "bigcartel";
      if (host.endsWith(".myshopify.com")) return "shopify";
      if (host.endsWith(".mybigcommerce.com")) return "bigcommerce";
      if (host.endsWith(".wixsite.com")) return "wix";
      if (host.endsWith(".beehiiv.com")) return "beehiiv";
      if (host.endsWith(".buttondown.email") || host.endsWith(".buttondown.com")) {
        return "buttondown";
      }
      if (host.endsWith(".squarespace.com")) return "squarespace";
    } catch {
      // ignore invalid URL
    }
  }

  if (!html) return "unknown";

  const headCloseIdx = html.search(/<\/head>/i);
  const headSliceEnd =
    headCloseIdx !== -1 ? Math.min(headCloseIdx + 7, 65_536) : Math.min(html.length, 24_576);
  const headLower = toAsciiLowerCase(html.slice(0, headSliceEnd));
  const topSliceEnd = Math.min(html.length, Math.max(headSliceEnd + 4_096, 32_768), 65_536);
  const topLower =
    topSliceEnd === headSliceEnd ? headLower : toAsciiLowerCase(html.slice(0, topSliceEnd));
  const tailLower = html.length > topSliceEnd ? toAsciiLowerCase(html.slice(-65_536)) : "";

  if (headLower.includes("substackcdn.com") || topLower.includes("substack.com/subscribe")) {
    return "substack";
  }
  if (/cdn\.shopify\.com|shopify\.theme|window\.shopify|shopifyanalytics/.test(topLower)) {
    return "shopify";
  }
  if (/woocommerce|wc-add-to-cart|wc_cart_fragments/.test(topLower)) {
    return "woocommerce";
  }
  if (
    hasGeneratorMeta(headLower, "bigcommerce") ||
    /cdn\d*\.bigcommerce\.com|bigcommerce\.com\/s-[a-z0-9]+|window\.bcdata\b|stencil-utils/.test(
      topLower
    ) ||
    /cdn\d*\.bigcommerce\.com|window\.bcdata\b/.test(tailLower)
  ) {
    return "bigcommerce";
  }
  if (headLower.includes("bigcartel.com")) {
    return "bigcartel";
  }
  if (
    hasGeneratorMeta(headLower, "magento") ||
    /text\/x-magento-init|mage\/cookies|mage\/requirejs|\/static\/frontend\/|\/media\/catalog\/product\/|magento_catalog|magento_ui|varien\/js\.js/.test(
      topLower
    ) ||
    /text\/x-magento-init|mage\/cookies|mage\/requirejs/.test(tailLower)
  ) {
    return "magento";
  }
  if (
    hasGeneratorMeta(headLower, "shopware") ||
    /\/bundles\/storefront\/|sw-cms-section|sw-cms-block|\/widgets\/checkout\/info|shopware-storefront|window\.shopware\b/.test(
      topLower
    ) ||
    /\/bundles\/storefront\//.test(tailLower)
  ) {
    return "shopware";
  }
  if (/squarespace\.com|sqs-add-to-cart|static1\.squarespace\.com/.test(topLower)) {
    return "squarespace";
  }
  if (
    hasGeneratorMeta(headLower, "wix.com") ||
    hasGeneratorMeta(headLower, "wix") ||
    /static\.wixstatic\.com|static\.parastorage\.com|wix-thunderbolt|x-wix-/.test(topLower)
  ) {
    return "wix";
  }
  if (
    topLower.includes("data-tralbum") ||
    topLower.includes("bc-page-properties") ||
    topLower.includes("bcbits.com")
  ) {
    return "bandcamp";
  }
  if (headLower.includes("ghost.org") || hasGeneratorMeta(headLower, "ghost")) {
    return "ghost";
  }
  if (topLower.includes("wp-content") || hasGeneratorMeta(headLower, "wordpress")) {
    return "wordpress";
  }
  if (headLower.includes("beehiiv.com") || headLower.includes("media.beehiiv.com")) {
    return "beehiiv";
  }
  if (headLower.includes("buttondown.email") || headLower.includes("buttondown.com")) {
    return "buttondown";
  }
  if (
    topLower.includes("__next_data__") ||
    topLower.includes("/_next/static/") ||
    tailLower.includes("__next_data__") ||
    tailLower.includes("/_next/static/")
  ) {
    return "nextjs";
  }
  if (
    topLower.includes("__nuxt__") ||
    topLower.includes("/_nuxt/") ||
    tailLower.includes("__nuxt__") ||
    tailLower.includes("/_nuxt/")
  ) {
    return "nuxt";
  }
  return "unknown";
}

/**
 * Detects structured JSON payloads embedded in static HTML.
 */
export function detectEmbeddedJsonHints(html: string): string[] {
  const hints: string[] = [];
  const lower = html.toLowerCase();

  if (
    lower.includes("__next_data__") &&
    hasTagMatching(
      lower,
      "script",
      (tag) => extractHtmlTagAttribute(tag, "id")?.trim() === "__next_data__"
    )
  ) {
    hints.push("__NEXT_DATA__");
  }
  if (
    lower.includes("window.__nuxt__") ||
    (lower.includes("__nuxt_data__") &&
      hasTagMatching(
        lower,
        "script",
        (tag) => extractHtmlTagAttribute(tag, "id")?.trim() === "__nuxt_data__"
      ))
  ) {
    hints.push("__NUXT__");
  }
  if (/shopifyanalytics|window\.shopify\b/.test(lower)) {
    hints.push("ShopifyAnalytics");
  }
  if (lower.includes("window.__initial_state__")) {
    hints.push("window.__INITIAL_STATE__");
  }
  if (
    lower.includes("application/ld+json") &&
    hasTagMatching(lower, "script", (tag) => {
      const type = extractHtmlTagAttribute(tag, "type")?.trim() ?? "";
      return /^application\/ld\+json\b/.test(type);
    })
  ) {
    hints.push("application/ld+json");
  }
  return hints;
}

/**
 * Heuristically determines whether HTML is a client-rendered SPA shell with little static text.
 */
export function isLikelySpaShell(html: string, precomputedWordCount?: number): boolean {
  const words =
    precomputedWordCount !== undefined
      ? precomputedWordCount
      : countWords(decodeHtmlText(stripHtmlToText(html, SPA_SHELL_DROP_TAGS)));

  if (words >= 40) return false;

  const lower = html.toLowerCase();
  const hasSpaMarkers =
    hasTagMatching(lower, "div", (tag) => {
      const id = extractHtmlTagAttribute(tag, "id")?.trim() ?? "";
      return SPA_ROOT_IDS.has(id);
    }) ||
    hasTagMatching(
      lower,
      "script",
      (tag) => extractHtmlTagAttribute(tag, "type")?.trim() === "module"
    ) ||
    lower.includes("window.__initial_state__") ||
    lower.includes("__next_data__") ||
    lower.includes("__nuxt__");

  return hasSpaMarkers;
}

export interface ProbeHomepageOptions {
  fetchRobots?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Fetches a site's homepage (and optionally `robots.txt`) to produce a reusable baseline profile.
 */
export async function probeHomepage(
  homepageUrl: string,
  fetcher: Fetcher,
  options: ProbeHomepageOptions = {}
): Promise<BaseProbeResult> {
  const home = await fetcher.fetch({
    url: homepageUrl,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 1_024 * 1024,
  });

  const html = home.status < 400 ? home.body : "";
  const doc = html ? parseHtmlDocument(html) : null;
  const meta = doc
    ? extractMetaTags(doc, home.finalUrl)
    : {
        title: null,
        documentTitle: null,
        description: null,
        canonicalUrl: null,
        og: {},
        twitter: {},
        meta: {},
      };

  const platform = detectPlatformFromHtml(html, home.finalUrl);
  const discoveredFeeds = doc ? discoverFeedsFromHtml(doc, home.finalUrl) : [];
  const embeddedJsonHints = html ? detectEmbeddedJsonHints(html) : [];
  const spaShell = html ? isLikelySpaShell(html) : false;

  let robotsSitemaps: string[] = [];
  let robotsCrawlDelayMs: number | null = null;

  if (options.fetchRobots ?? true) {
    try {
      const origin = new URL(home.finalUrl).origin;
      const robotsRes = await fetcher.fetch({
        url: `${origin}/robots.txt`,
        timeoutMs: 5_000,
        maxBytes: 256 * 1024,
      });
      if (robotsRes.status < 400 && robotsRes.body) {
        const parsedRobots = parseRobotsTxt(robotsRes.body, `${origin}/robots.txt`);
        robotsSitemaps = parsedRobots.sitemaps;
        robotsCrawlDelayMs = parsedRobots.crawlDelayMs;
      }
    } catch {
      // robots.txt is optional
    }
  }

  return {
    finalUrl: home.finalUrl,
    status: home.status,
    html,
    meta,
    platform,
    discoveredFeeds,
    robotsSitemaps,
    robotsCrawlDelayMs,
    embeddedJsonHints,
    isLikelySpaShell: spaShell,
  };
}
