/// <reference path="./web-auto-extractor.d.ts" />
import WebAutoExtractor from "@marbec/web-auto-extractor";
import { type DomDocument, parseHtmlDocument } from "./dom.js";
import {
  type JsonLdNode,
  extractJsonLdNodes,
  flattenJsonLdNodes,
  getJsonLdTypes,
} from "./jsonld.js";
import { type MicrodataItem, extractMetaTags, extractMicrodataItems } from "./microdata.js";

const STRUCTURED_NESTED_KEYS = [
  "mainEntity",
  "hasVariant",
  "albumRelease",
  "itemListElement",
] as const;

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ExtractedStructuredData {
  jsonld: JsonLdNode[];
  jsonldByType: Record<string, JsonLdNode[]>;
  microdata: Record<string, Record<string, unknown>[]>;
  rdfa: Record<string, Record<string, unknown>[]>;
  metatags: Record<string, string[]>;
  errors: unknown[];
}

export interface MatchedStructuredItem {
  source: "jsonld" | "microdata" | "rdfa";
  type: string;
  item: Record<string, unknown>;
}

/**
 * Strips common schema.org URL/CURIE prefixes from a type name.
 */
export function normalizeSchemaType(rawType: string): string {
  return rawType
    .trim()
    .replace(/^https?:\/\/(?:www\.)?schema\.org\//i, "")
    .replace(/^schema:/i, "");
}

function safeSignature(node: JsonLdNode): string | null {
  try {
    return JSON.stringify(node, (key, value: unknown) => {
      if (key === "@context" || key === "@location" || key === "@source") {
        return undefined;
      }
      return value;
    });
  } catch {
    return null;
  }
}

function addToTypeMap(map: Record<string, JsonLdNode[]>, typeName: string, node: JsonLdNode): void {
  if (!typeName || FORBIDDEN_RECORD_KEYS.has(typeName)) return;
  const existing = Object.hasOwn(map, typeName) ? map[typeName] : undefined;
  if (existing) {
    if (!existing.includes(node)) {
      existing.push(node);
    }
  } else {
    map[typeName] = [node];
  }
}

let sharedExtractor: WebAutoExtractor | null = null;

function getSharedExtractor(): WebAutoExtractor {
  if (!sharedExtractor) {
    sharedExtractor = new WebAutoExtractor();
  }
  return sharedExtractor;
}

function microdataItemToRecord(item: MicrodataItem): Record<string, unknown> {
  const rec = Object.create(null) as Record<string, unknown>;
  if (item.type.length === 1) {
    rec["@type"] = normalizeSchemaType(item.type[0] ?? "");
  } else if (item.type.length > 1) {
    rec["@type"] = item.type.map(normalizeSchemaType);
  }
  if (item.id) {
    rec["@id"] = item.id;
  }
  for (const [prop, values] of Object.entries(item.properties)) {
    if (FORBIDDEN_RECORD_KEYS.has(prop)) continue;
    const converted = values.map((v) => (typeof v === "string" ? v : microdataItemToRecord(v)));
    rec[prop] = converted.length === 1 ? converted[0] : converted;
  }
  return rec;
}

function buildFallbackMicrodataBuckets(
  items: MicrodataItem[]
): Record<string, Record<string, unknown>[]> {
  const buckets = Object.create(null) as Record<string, Record<string, unknown>[]>;
  for (const item of items) {
    const rec = microdataItemToRecord(item);
    const keys =
      item.type.length > 0 ? item.type.map(normalizeSchemaType).filter(Boolean) : ["unknown"];
    for (const key of keys) {
      if (!key || FORBIDDEN_RECORD_KEYS.has(key)) continue;
      const list = Object.hasOwn(buckets, key) ? buckets[key] : undefined;
      if (list) {
        list.push(rec);
      } else {
        buckets[key] = [rec];
      }
    }
  }
  return buckets;
}

export interface ExtractStructuredDataOptions {
  /** Optional pre-parsed DomDocument to avoid re-parsing HTML during fallback extraction. */
  doc?: DomDocument;
}

/**
 * Extracts JSON-LD, Microdata, RDFa, and metatags from HTML using `@marbec/web-auto-extractor`,
 * deduplicating multi-type JSON-LD references, flattening nested Schema.org containers, and
 * merging any JSON-LD script tags missed by strict `type="application/ld+json"` matching.
 */
export function extractStructuredData(
  html: string,
  options: ExtractStructuredDataOptions = {}
): ExtractedStructuredData {
  let rawMetatags: Record<string, string[]> = {};
  let rawMicrodata: Record<string, Record<string, unknown>[]> = {};
  let rawRdfa: Record<string, Record<string, unknown>[]> = {};
  let rawJsonld: Record<string, Record<string, unknown>[]> = {};
  const errors: unknown[] = [];

  let cachedDoc: DomDocument | null = options.doc ?? null;
  const getDoc = (): DomDocument => {
    if (!cachedDoc) {
      cachedDoc = parseHtmlDocument(html);
    }
    return cachedDoc;
  };

  try {
    const parsed = getSharedExtractor().parse(html);
    rawMetatags = parsed.metatags ?? {};
    rawMicrodata = parsed.microdata ?? {};
    rawRdfa = parsed.rdfa ?? {};
    rawJsonld = parsed.jsonld ?? {};
    if (Array.isArray(parsed.errors)) {
      errors.push(...parsed.errors);
    }
  } catch (err) {
    errors.push({
      message: err instanceof Error ? err.message : String(err),
      format: "web-auto-extractor",
    });
    const doc = getDoc();
    const fallbackMeta = extractMetaTags(doc);
    rawMetatags = { ...fallbackMeta.meta };
    if (fallbackMeta.documentTitle) {
      rawMetatags.title = [fallbackMeta.documentTitle];
    }
    const fallbackMicrodata = extractMicrodataItems(doc);
    if (fallbackMicrodata.length > 0) {
      rawMicrodata = buildFallbackMicrodataBuckets(fallbackMicrodata);
    }
  }

  // Deduplicate multi-type JSON-LD root entries by object reference across type buckets.
  const uniqueRoots: JsonLdNode[] = [];
  const seenRootRefs = new Set<Record<string, unknown>>();
  for (const entries of Object.values(rawJsonld)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      if (seenRootRefs.has(entry)) continue;
      seenRootRefs.add(entry);
      uniqueRoots.push(entry as JsonLdNode);
    }
  }

  const flattenedFromExtractor = flattenJsonLdNodes(uniqueRoots, {
    nestedKeys: STRUCTURED_NESTED_KEYS,
  });

  const jsonld: JsonLdNode[] = [];
  const seenNodeRefs = new Set<JsonLdNode>();
  const seenSignatures = new Set<string>();

  for (const node of flattenedFromExtractor) {
    if (seenNodeRefs.has(node)) continue;
    seenNodeRefs.add(node);
    jsonld.push(node);
    const sig = safeSignature(node);
    if (sig) seenSignatures.add(sig);
  }

  // Merge any JSON-LD nodes missed by WebAutoExtractor (e.g. `type="application/ld+json; charset=utf-8"`,
  // CDATA/comment wrappers, or root objects without @type containing nested typed entities).
  if (/ld\+json/i.test(html)) {
    const fallbackNodes = extractJsonLdNodes(cachedDoc ?? html, {
      nestedKeys: STRUCTURED_NESTED_KEYS,
    });
    for (const node of fallbackNodes) {
      const sig = safeSignature(node);
      if (sig && seenSignatures.has(sig)) continue;
      if (sig) seenSignatures.add(sig);
      jsonld.push(node);
    }
  }

  const jsonldByType: Record<string, JsonLdNode[]> = {};
  for (const node of jsonld) {
    for (const rawType of getJsonLdTypes(node)) {
      const normalized = normalizeSchemaType(rawType);
      addToTypeMap(jsonldByType, normalized, node);
    }
  }

  return {
    jsonld,
    jsonldByType,
    microdata: rawMicrodata,
    rdfa: rawRdfa,
    metatags: rawMetatags,
    errors,
  };
}

/**
 * Searches extracted JSON-LD, Microdata, and RDFa items for entries matching the given type matcher.
 */
export function findStructuredItemsByTypes(
  data: ExtractedStructuredData,
  matcher: RegExp | readonly string[]
): MatchedStructuredItem[] {
  const safeRegex =
    matcher instanceof RegExp
      ? new RegExp(matcher.source, matcher.flags.replace(/[gy]/g, ""))
      : null;
  const targetSet = Array.isArray(matcher)
    ? new Set(matcher.map((t) => normalizeSchemaType(t).toLowerCase()))
    : null;

  const matchTypeToken = (rawType: string): string | null => {
    const normalized = normalizeSchemaType(rawType);
    if (!normalized) return null;
    if (safeRegex) {
      return safeRegex.test(normalized) || (normalized !== rawType && safeRegex.test(rawType))
        ? normalized
        : null;
    }
    if (targetSet?.has(normalized.toLowerCase()) || targetSet?.has(rawType.toLowerCase())) {
      return normalized;
    }
    return null;
  };

  const results: MatchedStructuredItem[] = [];

  for (const node of data.jsonld) {
    for (const rawType of getJsonLdTypes(node)) {
      const matched = matchTypeToken(rawType);
      if (matched) {
        results.push({ source: "jsonld", type: matched, item: node });
        break;
      }
    }
  }

  const collectRecordItems = (
    source: "microdata" | "rdfa",
    bucket: Record<string, Record<string, unknown>[]>
  ) => {
    const seenItems = new Set<Record<string, unknown>>();
    for (const [rawKey, items] of Object.entries(bucket)) {
      if (!Array.isArray(items)) continue;
      const tokens = rawKey.trim().split(/\s+/).filter(Boolean);
      let matched: string | null = null;
      for (const tok of tokens) {
        matched = matchTypeToken(tok);
        if (matched) break;
      }
      if (!matched) continue;
      for (const item of items) {
        if (item && typeof item === "object" && !seenItems.has(item)) {
          seenItems.add(item);
          results.push({ source, type: matched, item });
        }
      }
    }
  };

  collectRecordItems("microdata", data.microdata);
  collectRecordItems("rdfa", data.rdfa);

  return results;
}
