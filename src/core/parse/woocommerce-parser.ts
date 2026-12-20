import { decodeHtmlText } from "./entities.js";
import { resolveAbsoluteHttpUrl } from "./url.js";

export interface WooCommerceVariationAttribute {
  name: string;
  value: string;
}

export interface WooCommerceVariation {
  id: number | string;
  attributes: WooCommerceVariationAttribute[];
}

export interface WooCommerceTaxonomyTerm {
  id: number | string | null;
  name: string;
  slug: string | null;
}

export interface WooCommerceProductSummary {
  id: number | string;
  slug: string;
  url: string;
  name: string;
  type: string | null;
  sku: string | null;
  shortDescriptionHtml: string;
  descriptionHtml: string;
  /** Formatted decimal price string (e.g. `"299.00"`) derived from `prices.price` and `prices.currency_minor_unit`. */
  price: string | null;
  /** Formatted decimal regular price string, or `null` if absent. */
  regularPrice: string | null;
  /** Formatted decimal sale price string, or `null` if absent. */
  salePrice: string | null;
  /** Raw integer minor-unit price (e.g. `29900` for `$299.00` with `currencyMinorUnit: 2`). */
  priceMinorUnits: number | null;
  /** Raw integer minor-unit regular price, or `null`. */
  regularPriceMinorUnits: number | null;
  /** Raw integer minor-unit sale price, or `null`. */
  salePriceMinorUnits: number | null;
  /** Formatted minimum price from `prices.price_range.min_amount`, or `null`. */
  minPrice: string | null;
  /** Formatted maximum price from `prices.price_range.max_amount`, or `null`. */
  maxPrice: string | null;
  currencyCode: string | null;
  currencyMinorUnit: number;
  onSale: boolean | null;
  isInStock: boolean | null;
  isOnBackorder: boolean | null;
  isPurchasable: boolean | null;
  images: string[];
  categories: WooCommerceTaxonomyTerm[];
  brands: WooCommerceTaxonomyTerm[];
  tags: WooCommerceTaxonomyTerm[];
  variations: WooCommerceVariation[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function readOptionalDecodedText(val: unknown): string | null {
  if (typeof val === "string") {
    return decodeHtmlText(val) || null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function normalizeImageUrl(raw: unknown, origin: string): string | null {
  const rawSrc =
    typeof raw === "string" ? raw : isRecord(raw) && typeof raw.src === "string" ? raw.src : null;
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  return resolveAbsoluteHttpUrl(candidate, origin);
}

function parseMinorUnitInteger(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) return null;
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function formatMinorUnits(minorUnits: number | null, minorUnitDecimals: number): string | null {
  if (minorUnits === null) return null;
  const digits = String(minorUnits);
  if (minorUnitDecimals <= 0) return digits;
  const padded = digits.padStart(minorUnitDecimals + 1, "0");
  return `${padded.slice(0, -minorUnitDecimals)}.${padded.slice(-minorUnitDecimals)}`;
}

function parseTaxonomyTerms(raw: unknown): WooCommerceTaxonomyTerm[] {
  if (!Array.isArray(raw)) return [];
  const terms: WooCommerceTaxonomyTerm[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const name = decodeHtmlText(entry);
      if (name) terms.push({ id: null, name, slug: null });
      continue;
    }
    if (!isRecord(entry)) continue;
    const name = readOptionalDecodedText(entry.name);
    if (!name) continue;
    const id = typeof entry.id === "number" || typeof entry.id === "string" ? entry.id : null;
    const slug = readOptionalTrimmed(entry.slug);
    terms.push({ id, name, slug });
  }
  return terms;
}

function parseVariations(raw: unknown): WooCommerceVariation[] {
  if (!Array.isArray(raw)) return [];
  const variations: WooCommerceVariation[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.id !== "number" && typeof entry.id !== "string") continue;
    const rawAttrs = Array.isArray(entry.attributes) ? entry.attributes : [];
    const attributes: WooCommerceVariationAttribute[] = [];
    for (const attr of rawAttrs) {
      if (!isRecord(attr)) continue;
      const name = readOptionalDecodedText(attr.name);
      const value = readOptionalDecodedText(attr.value);
      if (name && value) {
        attributes.push({ name, value });
      }
    }
    variations.push({ id: entry.id, attributes });
  }
  return variations;
}

function resolveProductUrl(rawPermalink: unknown, slug: string, origin: string): string | null {
  const permalink = typeof rawPermalink === "string" ? rawPermalink.trim() : "";
  if (/^https?:\/\//i.test(permalink)) {
    try {
      const parsed = new URL(permalink);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.toString();
      }
    } catch {
      // fall through to slug fallback
    }
  }
  if (slug) {
    return `${origin}/product/${encodeURIComponent(slug)}/`;
  }
  return null;
}

/**
 * Normalizes a WooCommerce Store API (`/wp-json/wc/store/v1/products`) payload
 * into typed product summaries with minor-unit decimal price conversion.
 */
export function parseWooCommerceProductsJson(
  rawJson: string | unknown,
  storeOrigin: string
): WooCommerceProductSummary[] {
  const parsed = typeof rawJson === "string" ? (JSON.parse(rawJson) as unknown) : rawJson;
  if (!parsed || typeof parsed !== "object") return [];

  const origin = new URL(storeOrigin).origin;
  const productsRaw = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { products?: unknown }).products)
      ? ((parsed as { products: unknown[] }).products ?? [])
      : [];

  const results: WooCommerceProductSummary[] = [];

  for (const raw of productsRaw) {
    if (!isRecord(raw)) continue;

    const rawSlug = readOptionalTrimmed(raw.slug) ?? "";
    const url = resolveProductUrl(raw.permalink, rawSlug, origin);
    if (!url) continue;

    let slug = rawSlug;
    if (!slug) {
      try {
        const segs = new URL(url).pathname.split("/").filter(Boolean);
        slug = segs[segs.length - 1] ?? "";
      } catch {
        slug = "";
      }
    }
    if (!slug && (typeof raw.id === "number" || typeof raw.id === "string")) {
      slug = String(raw.id);
    }

    const id = typeof raw.id === "number" || typeof raw.id === "string" ? raw.id : slug;
    const name = readOptionalDecodedText(raw.name) || slug;

    const prices = isRecord(raw.prices) ? raw.prices : null;
    const rawMinorUnit = prices?.currency_minor_unit;
    const parsedMinorUnit =
      typeof rawMinorUnit === "number"
        ? rawMinorUnit
        : typeof rawMinorUnit === "string" && /^\d+$/.test(rawMinorUnit.trim())
          ? Number.parseInt(rawMinorUnit.trim(), 10)
          : Number.NaN;
    const currencyMinorUnit =
      Number.isInteger(parsedMinorUnit) && parsedMinorUnit >= 0 && parsedMinorUnit <= 6
        ? parsedMinorUnit
        : 2;

    const priceMinorUnits = parseMinorUnitInteger(prices?.price);
    const regularPriceMinorUnits = parseMinorUnitInteger(prices?.regular_price);
    const salePriceMinorUnits = parseMinorUnitInteger(prices?.sale_price);

    const priceRange = prices && isRecord(prices.price_range) ? prices.price_range : null;
    const minPriceMinor = parseMinorUnitInteger(priceRange?.min_amount);
    const maxPriceMinor = parseMinorUnitInteger(priceRange?.max_amount);

    const rawCurrency = readOptionalTrimmed(prices?.currency_code);
    const currencyCode = rawCurrency ? rawCurrency.toUpperCase() : null;

    const images = Array.isArray(raw.images)
      ? raw.images
          .map((img) => normalizeImageUrl(img, origin))
          .filter((src): src is string => Boolean(src))
      : [];

    results.push({
      id,
      slug,
      url,
      name,
      type: readOptionalTrimmed(raw.type),
      sku: readOptionalTrimmed(raw.sku),
      shortDescriptionHtml: typeof raw.short_description === "string" ? raw.short_description : "",
      descriptionHtml: typeof raw.description === "string" ? raw.description : "",
      price: formatMinorUnits(priceMinorUnits, currencyMinorUnit),
      regularPrice: formatMinorUnits(regularPriceMinorUnits, currencyMinorUnit),
      salePrice: formatMinorUnits(salePriceMinorUnits, currencyMinorUnit),
      priceMinorUnits,
      regularPriceMinorUnits,
      salePriceMinorUnits,
      minPrice: formatMinorUnits(minPriceMinor, currencyMinorUnit),
      maxPrice: formatMinorUnits(maxPriceMinor, currencyMinorUnit),
      currencyCode,
      currencyMinorUnit,
      onSale: typeof raw.on_sale === "boolean" ? raw.on_sale : null,
      isInStock: typeof raw.is_in_stock === "boolean" ? raw.is_in_stock : null,
      isOnBackorder: typeof raw.is_on_backorder === "boolean" ? raw.is_on_backorder : null,
      isPurchasable: typeof raw.is_purchasable === "boolean" ? raw.is_purchasable : null,
      images,
      categories: parseTaxonomyTerms(raw.categories),
      brands: parseTaxonomyTerms(raw.brands),
      tags: parseTaxonomyTerms(raw.tags),
      variations: parseVariations(raw.variations),
    });
  }

  return results;
}
