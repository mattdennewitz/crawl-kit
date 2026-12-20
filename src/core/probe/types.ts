import type { CapturedJsonResponse, FetchTier } from "../fetch/fetcher.js";
import type { DiscoveredFeed, FeedFormat } from "../parse/feed-parser.js";
import type { PageMetaTags } from "../parse/microdata.js";
import type { ShopifyProductSummary } from "../parse/shopify-parser.js";
import type { SitemapIndexEntry, SitemapUrlEntry } from "../parse/sitemap-parser.js";
import type { ExtractedStructuredData } from "../parse/structured-data.js";
import type { WooCommerceProductSummary } from "../parse/woocommerce-parser.js";

export type PlatformHint =
  | "shopify"
  | "woocommerce"
  | "bigcommerce"
  | "bigcartel"
  | "magento"
  | "shopware"
  | "squarespace"
  | "wix"
  | "bandcamp"
  | "substack"
  | "ghost"
  | "wordpress"
  | "beehiiv"
  | "buttondown"
  | "nextjs"
  | "nuxt"
  | "unknown";

export interface BaseProbeResult {
  finalUrl: string;
  status: number;
  html: string;
  meta: PageMetaTags;
  platform: PlatformHint;
  discoveredFeeds: DiscoveredFeed[];
  robotsSitemaps: string[];
  robotsCrawlDelayMs: number | null;
  embeddedJsonHints: string[];
  isLikelySpaShell: boolean;
}

export interface FeedProbeResult {
  feedUrl: string | null;
  feedType: FeedFormat | null;
  feedTitle: string | null;
  isFullContent: boolean;
  itemCount: number;
  testedUrls: string[];
}

export interface SitemapProbeResult {
  sitemapUrl: string | null;
  kind: "index" | "urlset" | null;
  childSitemaps: SitemapIndexEntry[];
  sampleUrls: SitemapUrlEntry[];
  totalEntries: number;
}

export interface StoreApiProbeResult {
  apiType: "shopify_json" | "woocommerce_store_api" | null;
  endpointUrl: string | null;
  sampleCount: number;
  sampleProductUrls: string[];
  sampleProducts?: ShopifyProductSummary[];
  sampleWooCommerceProducts?: WooCommerceProductSummary[];
}

export type PageDataStrategy =
  | "static_jsonld"
  | "static_microdata"
  | "static_embedded_json"
  | "static_html"
  | "browser_xhr_json"
  | "browser_dom"
  | "none";

export interface PageDataProbeResult {
  sampleUrl: string;
  strategy: PageDataStrategy;
  tierUsed: FetchTier;
  staticStatus: number | null;
  requiresBrowser: boolean;
  jsonLdCount: number;
  microdataCount: number;
  wordCount: number;
  embeddedJsonHints: string[];
  discoveredJsonApiUrls: string[];
  meta: PageMetaTags | null;
  structuredData?: ExtractedStructuredData | null;
  capturedJsonResponses?: CapturedJsonResponse[];
}
