import { type DomDocument, parseHtmlDocument } from "./dom.js";
import { resolveAbsoluteHttpUrl } from "./url.js";

export interface HreflangAlternate {
  hreflang: string;
  href: string;
}

/**
 * Extracts `<link rel="alternate" hreflang="..." href="...">` entries from HTML or a `DomDocument`,
 * resolving relative `href` values against `baseUrl` and discarding non-HTTP(S) targets.
 */
export function extractHreflangAlternates(
  htmlOrDoc: string | DomDocument,
  baseUrl: string
): HreflangAlternate[] {
  const doc = typeof htmlOrDoc === "string" ? parseHtmlDocument(htmlOrDoc) : htmlOrDoc;
  const out: HreflangAlternate[] = [];
  for (const linkEl of Array.from(doc.querySelectorAll("link[rel]"))) {
    const relTokens = (linkEl.getAttribute("rel") ?? "").trim().toLowerCase().split(/\s+/);
    if (!relTokens.includes("alternate")) continue;
    const hreflang = (linkEl.getAttribute("hreflang") ?? "").trim().toLowerCase();
    const rawHref = linkEl.getAttribute("href")?.trim();
    if (!hreflang || !rawHref) continue;
    const resolved = resolveAbsoluteHttpUrl(rawHref, baseUrl);
    if (resolved) {
      out.push({ hreflang, href: resolved });
    }
  }
  return out;
}

function normalizeLocaleTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, "-");
}

/**
 * Picks the best matching alternate URL for `preferredLocale`:
 * 1. Exact locale match (e.g. `"en-us"` -> `"en-us"`),
 * 2. Exact language-prefix match (e.g. `"en-us"` -> `"en"`),
 * 3. Same-language regional fallback (e.g. `"en-us"` -> `"en-gb"`).
 */
export function pickPreferredLocaleUrl(
  alternates: readonly HreflangAlternate[],
  preferredLocale: string | null | undefined
): string | null {
  if (!preferredLocale) return null;
  const target = normalizeLocaleTag(preferredLocale);
  if (!target) return null;

  const exact = alternates.find((a) => normalizeLocaleTag(a.hreflang) === target);
  if (exact) return exact.href;

  const langPrefix = target.split("-")[0] ?? target;
  const genericLangMatch = alternates.find((a) => normalizeLocaleTag(a.hreflang) === langPrefix);
  if (genericLangMatch) return genericLangMatch.href;

  const regionalPrefixMatch = alternates.find((a) =>
    normalizeLocaleTag(a.hreflang).startsWith(`${langPrefix}-`)
  );
  return regionalPrefixMatch?.href ?? null;
}
