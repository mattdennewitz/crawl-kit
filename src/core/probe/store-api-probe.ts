import type { Fetcher } from "../fetch/fetcher.js";
import { assertSafeUrl } from "../fetch/ssrf.js";
import { parseShopifyProductsJson } from "../parse/shopify-parser.js";
import type { PlatformHint, StoreApiProbeResult } from "./types.js";

export interface ProbeStoreApisParams {
  baseUrl: string;
  platform?: PlatformHint;
  fetcher: Fetcher;
}

interface RawWooStoreProduct {
  permalink?: string;
  slug?: string;
}

function safeOrigin(url: string, fallbackOrigin: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return fallbackOrigin;
  }
}

/**
 * Probes structured storefront JSON endpoints (Shopify `/products.json` and
 * WooCommerce Store API) so catalog crawls can avoid unnecessary HTML scraping.
 */
export async function probeStoreApis(params: ProbeStoreApisParams): Promise<StoreApiProbeResult> {
  const origin = new URL(params.baseUrl).origin;
  const platform = params.platform ?? "unknown";

  if (platform === "shopify" || platform === "unknown") {
    const shopifyEndpoint = `${origin}/products.json?limit=5`;
    try {
      const res = await params.fetcher.fetch({
        url: shopifyEndpoint,
        timeoutMs: 8_000,
        maxBytes: 512 * 1024,
        headers: { Accept: "application/json" },
      });
      if (res.status < 400 && res.body) {
        const finalOrigin = safeOrigin(res.finalUrl, origin);
        const products = parseShopifyProductsJson(res.body, finalOrigin);
        if (products.length > 0) {
          const sampleProducts = products.slice(0, 5);
          return {
            apiType: "shopify_json",
            endpointUrl: `${finalOrigin}/products.json`,
            sampleCount: products.length,
            sampleProductUrls: sampleProducts.map((p) => p.url),
            sampleProducts,
          };
        }
      }
    } catch {
      // fall through
    }
  }

  if (platform === "woocommerce" || platform === "wordpress" || platform === "unknown") {
    const wooEndpoint = `${origin}/wp-json/wc/store/v1/products?per_page=5`;
    try {
      const res = await params.fetcher.fetch({
        url: wooEndpoint,
        timeoutMs: 8_000,
        maxBytes: 512 * 1024,
        headers: { Accept: "application/json" },
      });
      if (res.status < 400 && res.body) {
        const finalOrigin = safeOrigin(res.finalUrl, origin);
        const parsed = JSON.parse(res.body) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0) {
          const urls = (parsed as unknown[])
            .map((raw) => {
              if (!raw || typeof raw !== "object") return null;
              const p = raw as RawWooStoreProduct;
              const rawPermalink = typeof p.permalink === "string" ? p.permalink.trim() : "";
              if (/^https?:\/\//i.test(rawPermalink)) {
                try {
                  return assertSafeUrl(rawPermalink).toString();
                } catch {
                  // fall through to slug fallback
                }
              }
              if (typeof p.slug === "string" && p.slug) {
                return `${finalOrigin}/product/${encodeURIComponent(p.slug)}/`;
              }
              return null;
            })
            .filter((u): u is string => Boolean(u));

          if (urls.length > 0) {
            return {
              apiType: "woocommerce_store_api",
              endpointUrl: `${finalOrigin}/wp-json/wc/store/v1/products`,
              sampleCount: parsed.length,
              sampleProductUrls: urls.slice(0, 5),
            };
          }
        }
      }
    } catch {
      // fall through
    }
  }

  return {
    apiType: null,
    endpointUrl: null,
    sampleCount: 0,
    sampleProductUrls: [],
  };
}
