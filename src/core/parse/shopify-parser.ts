import { decodeHtmlText } from "./entities.js";
import { resolveAbsoluteHttpUrl } from "./url.js";

export interface ShopifyVariant {
  id: number | string;
  title: string;
  sku: string | null;
  price: string | null;
  compareAtPrice: string | null;
  available: boolean | null;
  option1: string | null;
  option2: string | null;
  option3: string | null;
  barcode: string | null;
  requiresShipping: boolean | null;
  inventoryPolicy?: string;
  featuredImage?: string;
}

export interface ShopifyProductSummary {
  id: number | string;
  handle: string;
  url: string;
  title: string;
  vendor: string | null;
  productType: string | null;
  bodyHtml: string;
  tags: string[];
  options: string[];
  publishedAt: string | null;
  updatedAt: string | null;
  images: string[];
  variants: ShopifyVariant[];
}

interface RawShopifyProduct {
  id?: unknown;
  handle?: unknown;
  title?: unknown;
  vendor?: unknown;
  product_type?: unknown;
  body_html?: unknown;
  tags?: unknown;
  options?: unknown;
  published_at?: unknown;
  updated_at?: unknown;
  images?: unknown;
  variants?: unknown;
}

function readOptionalText(val: unknown): string | null {
  if (typeof val === "string") {
    return decodeHtmlText(val) || null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function readOptionalTrimmed(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed || null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function normalizeShopifyImageUrl(raw: unknown, origin: string): string | null {
  const rawSrc =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && typeof (raw as { src?: unknown }).src === "string"
        ? (raw as { src: string }).src
        : null;
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  return resolveAbsoluteHttpUrl(candidate, origin);
}

/**
 * Normalizes a Shopify `/products.json` payload into typed product summaries.
 */
export function parseShopifyProductsJson(
  rawJson: string | unknown,
  storeOrigin: string
): ShopifyProductSummary[] {
  const parsed = typeof rawJson === "string" ? (JSON.parse(rawJson) as unknown) : rawJson;
  if (!parsed || typeof parsed !== "object") return [];

  const origin = new URL(storeOrigin).origin;
  const productsRaw = Array.isArray(parsed)
    ? (parsed as RawShopifyProduct[])
    : Array.isArray((parsed as { products?: unknown }).products)
      ? ((parsed as { products: RawShopifyProduct[] }).products ?? [])
      : [];

  const results: ShopifyProductSummary[] = [];

  for (const p of productsRaw) {
    if (!p || typeof p !== "object") continue;
    if (typeof p.handle !== "string" && typeof p.handle !== "number") continue;
    const handle = String(p.handle).trim();
    if (!handle) continue;

    const tags = Array.isArray(p.tags)
      ? p.tags
          .filter((t): t is string | number => typeof t === "string" || typeof t === "number")
          .map((t) => String(t).trim())
          .filter(Boolean)
      : typeof p.tags === "string"
        ? p.tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : [];

    const options = Array.isArray(p.options)
      ? p.options
          .map((opt) => {
            if (typeof opt === "string") return decodeHtmlText(opt);
            if (
              opt &&
              typeof opt === "object" &&
              typeof (opt as { name?: unknown }).name === "string"
            ) {
              return decodeHtmlText((opt as { name: string }).name);
            }
            return "";
          })
          .filter(Boolean)
      : [];

    const rawImages = Array.isArray(p.images) ? p.images : [];
    const images = rawImages
      .map((img) => normalizeShopifyImageUrl(img, origin))
      .filter((src): src is string => Boolean(src));

    const rawVariants = Array.isArray(p.variants) ? p.variants : [];
    const variants: ShopifyVariant[] = [];
    for (const rawVariant of rawVariants) {
      if (!rawVariant || typeof rawVariant !== "object") continue;
      const v = rawVariant as Record<string, unknown>;
      if (typeof v.id !== "number" && typeof v.id !== "string") continue;

      const inventoryPolicy = readOptionalTrimmed(v.inventory_policy);
      const featuredImage = normalizeShopifyImageUrl(v.featured_image, origin);

      variants.push({
        id: v.id,
        title: (typeof v.title === "string" ? decodeHtmlText(v.title) : "") || "Default",
        sku: readOptionalTrimmed(v.sku),
        price: readOptionalTrimmed(v.price),
        compareAtPrice: readOptionalTrimmed(v.compare_at_price),
        available: typeof v.available === "boolean" ? v.available : null,
        option1: readOptionalText(v.option1),
        option2: readOptionalText(v.option2),
        option3: readOptionalText(v.option3),
        barcode: readOptionalTrimmed(v.barcode),
        requiresShipping: typeof v.requires_shipping === "boolean" ? v.requires_shipping : null,
        ...(inventoryPolicy ? { inventoryPolicy } : {}),
        ...(featuredImage ? { featuredImage } : {}),
      });
    }

    const id = typeof p.id === "number" || typeof p.id === "string" ? p.id : handle;

    results.push({
      id,
      handle,
      url: `${origin}/products/${encodeURIComponent(handle)}`,
      title: (typeof p.title === "string" ? decodeHtmlText(p.title) : "") || handle,
      vendor: readOptionalText(p.vendor),
      productType: readOptionalText(p.product_type),
      bodyHtml: typeof p.body_html === "string" ? p.body_html : "",
      tags,
      options,
      publishedAt: typeof p.published_at === "string" ? p.published_at : null,
      updatedAt: typeof p.updated_at === "string" ? p.updated_at : null,
      images,
      variants,
    });
  }

  return results;
}
