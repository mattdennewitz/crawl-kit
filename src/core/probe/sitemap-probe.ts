import type { Fetcher } from "../fetch/fetcher.js";
import { parseSitemapXml } from "../parse/sitemap-parser.js";
import type { SitemapProbeResult } from "./types.js";

export const COMMON_SITEMAP_PATHS = [
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/sitemap_products_1.xml",
  "/wp-sitemap.xml",
  "/product-sitemap.xml",
  "/store-products-sitemap.xml",
  "/sitemaps/sitemap.xml",
  "/xmlsitemap.php",
  "/sitemap.ols.xml",
  "/sitemap.xml.gz",
] as const;

export interface ProbeSitemapsParams {
  baseUrl: string;
  robotsSitemaps?: string[];
  commonPaths?: readonly string[];
  maxCandidates?: number;
  maxBytes?: number;
  fetcher: Fetcher;
}

/**
 * Probes `robots.txt` sitemap URLs and common XML sitemap paths, returning the first
 * parseable `<sitemapindex>` or `<urlset>`.
 */
export async function probeSitemaps(params: ProbeSitemapsParams): Promise<SitemapProbeResult> {
  const candidates: string[] = [];
  const pushCandidate = (url: string) => {
    if (!candidates.includes(url)) {
      candidates.push(url);
    }
  };

  for (const url of params.robotsSitemaps ?? []) {
    pushCandidate(url);
  }

  for (const path of params.commonPaths ?? COMMON_SITEMAP_PATHS) {
    try {
      pushCandidate(new URL(path, params.baseUrl).toString());
    } catch {
      // ignore invalid URL
    }
  }

  const maxCandidates = params.maxCandidates ?? 12;
  const maxBytes = params.maxBytes ?? 4 * 1024 * 1024;
  let emptyFallback: SitemapProbeResult | null = null;

  for (const url of candidates.slice(0, maxCandidates)) {
    try {
      const res = await params.fetcher.fetch({
        url,
        timeoutMs: 10_000,
        maxBytes,
        decompressGzip: true,
      });
      if (res.status >= 400 || !res.body) continue;

      const parsed = parseSitemapXml(res.body, res.finalUrl);
      if (parsed.kind === "index") {
        const result: SitemapProbeResult = {
          sitemapUrl: res.finalUrl,
          kind: "index",
          childSitemaps: parsed.sitemaps,
          sampleUrls: [],
          totalEntries: parsed.sitemaps.length,
        };
        if (parsed.sitemaps.length > 0) {
          return result;
        }
        if (!emptyFallback) emptyFallback = result;
        continue;
      }

      const result: SitemapProbeResult = {
        sitemapUrl: res.finalUrl,
        kind: "urlset",
        childSitemaps: [],
        sampleUrls: parsed.urls.slice(0, 25),
        totalEntries: parsed.urls.length,
      };
      if (parsed.urls.length > 0) {
        return result;
      }
      if (!emptyFallback) emptyFallback = result;
    } catch {
      // try next sitemap candidate
    }
  }

  return (
    emptyFallback ?? {
      sitemapUrl: null,
      kind: null,
      childSitemaps: [],
      sampleUrls: [],
      totalEntries: 0,
    }
  );
}
