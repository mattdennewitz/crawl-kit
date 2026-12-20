import type { Fetcher } from "../fetch/fetcher.js";
import { assertSafeUrl } from "../fetch/ssrf.js";
import { parseShopifyProductsJson } from "../parse/shopify-parser.js";
import { parseWooCommerceProductsJson } from "../parse/woocommerce-parser.js";
import type { PlatformHint, StoreApiProbeResult } from "./types.js";

export interface ProbeStoreApisParams {
  baseUrl: string;
  platform?: PlatformHint;
  fetcher: Fetcher;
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
          const products = parseWooCommerceProductsJson(parsed, finalOrigin);
          const safeProducts = products
            .map((product) => {
              try {
                const safeUrl = assertSafeUrl(product.url).toString();
                return safeUrl === product.url ? product : { ...product, url: safeUrl };
              } catch {
                if (product.slug) {
                  return {
                    ...product,
                    url: `${finalOrigin}/product/${encodeURIComponent(product.slug)}/`,
                  };
                }
                return null;
              }
            })
            .filter((p): p is NonNullable<typeof p> => Boolean(p));

          if (safeProducts.length > 0) {
            const sampleWoo = safeProducts.slice(0, 5);
            return {
              apiType: "woocommerce_store_api",
              endpointUrl: `${finalOrigin}/wp-json/wc/store/v1/products`,
              sampleCount: safeProducts.length,
              sampleProductUrls: sampleWoo.map((p) => p.url),
              sampleWooCommerceProducts: sampleWoo,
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
