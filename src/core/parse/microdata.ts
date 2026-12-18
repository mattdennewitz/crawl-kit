import { type DomDocument, type DomElement, parseHtmlDocument } from "./dom.js";
import { decodeHtmlText } from "./entities.js";

export interface PageMetaTags {
  title: string | null;
  documentTitle: string | null;
  description: string | null;
  canonicalUrl: string | null;
  og: Record<string, string[]>;
  twitter: Record<string, string[]>;
  meta: Record<string, string[]>;
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function pushRecordValue(record: Record<string, string[]>, key: string, value: string): void {
  const norm = key.trim().toLowerCase();
  if (!norm || !value || FORBIDDEN_RECORD_KEYS.has(norm)) return;
  const list = Object.hasOwn(record, norm) ? record[norm] : undefined;
  if (list) {
    list.push(value);
  } else {
    record[norm] = [value];
  }
}

/**
 * Extracts `<title>`, canonical URL, `<meta name=...>`, OpenGraph (`og:*`),
 * and Twitter Card (`twitter:*`) metadata from an HTML string or DomDocument.
 */
export function extractMetaTags(htmlOrDoc: string | DomDocument, baseUrl?: string): PageMetaTags {
  const doc = typeof htmlOrDoc === "string" ? parseHtmlDocument(htmlOrDoc) : htmlOrDoc;
  const rawTitle = Array.from(doc.querySelectorAll("title"))[0]?.textContent ?? null;
  const documentTitle = rawTitle ? decodeHtmlText(rawTitle) || null : null;

  const og = Object.create(null) as Record<string, string[]>;
  const twitter = Object.create(null) as Record<string, string[]>;
  const meta = Object.create(null) as Record<string, string[]>;

  for (const el of Array.from(doc.querySelectorAll("meta"))) {
    const rawContent = el.getAttribute("content");
    if (!rawContent) continue;
    const content = decodeHtmlText(rawContent);
    if (!content) continue;

    const property = el.getAttribute("property")?.trim().toLowerCase() ?? "";
    const name = el.getAttribute("name")?.trim().toLowerCase() ?? "";

    if (property.startsWith("og:")) {
      pushRecordValue(og, property.slice(3), content);
    } else if (name.startsWith("og:")) {
      pushRecordValue(og, name.slice(3), content);
    }

    if (name.startsWith("twitter:")) {
      pushRecordValue(twitter, name.slice(8), content);
    } else if (property.startsWith("twitter:")) {
      pushRecordValue(twitter, property.slice(8), content);
    }

    if (name) {
      pushRecordValue(meta, name, content);
    }
    if (property && property !== name) {
      pushRecordValue(meta, property, content);
    }
  }

  let canonicalUrl: string | null = null;
  for (const linkEl of Array.from(doc.querySelectorAll("link[rel]"))) {
    const relTokens = (linkEl.getAttribute("rel") ?? "").trim().toLowerCase().split(/\s+/);
    if (!relTokens.includes("canonical")) continue;
    const rawHref = linkEl.getAttribute("href")?.trim();
    if (!rawHref) continue;
    try {
      const resolved = baseUrl ? new URL(rawHref, baseUrl) : new URL(rawHref);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        canonicalUrl = resolved.toString();
        break;
      }
    } catch {
      // ignore invalid or non-HTTP(S) canonical URL
    }
  }

  const title = og.title?.[0] ?? documentTitle;
  const description = meta.description?.[0] ?? og.description?.[0] ?? null;

  return {
    title,
    documentTitle,
    description,
    canonicalUrl,
    og,
    twitter,
    meta,
  };
}

export interface MicrodataItem {
  type: string[];
  id: string | null;
  properties: Record<string, Array<string | MicrodataItem>>;
}

function resolveMaybeRelativeUrl(raw: string, baseUrl?: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function readMicrodataPrimitiveValue(el: DomElement, baseUrl?: string): string {
  const tag = el.tagName.toLowerCase();
  if (tag === "meta") {
    return decodeHtmlText(el.getAttribute("content") ?? "");
  }
  if (tag === "a" || tag === "area" || tag === "link") {
    return resolveMaybeRelativeUrl(el.getAttribute("href") ?? "", baseUrl);
  }
  if (tag === "img") {
    const src = (el.getAttribute("src") ?? "").trim();
    const dataSrc = (el.getAttribute("data-src") ?? "").trim();
    const chosen = !src || /^data:/i.test(src) ? dataSrc || src : src;
    return resolveMaybeRelativeUrl(chosen, baseUrl);
  }
  if (
    tag === "audio" ||
    tag === "video" ||
    tag === "source" ||
    tag === "embed" ||
    tag === "iframe" ||
    tag === "track"
  ) {
    return resolveMaybeRelativeUrl(el.getAttribute("src") ?? "", baseUrl);
  }
  if (tag === "object") {
    return resolveMaybeRelativeUrl(el.getAttribute("data") ?? "", baseUrl);
  }
  if (tag === "data" || tag === "meter") {
    const val = el.getAttribute("value");
    return val != null ? decodeHtmlText(val) : decodeHtmlText(el.textContent ?? "");
  }
  if (tag === "time") {
    const dt = el.getAttribute("datetime");
    return dt != null ? dt.trim() : decodeHtmlText(el.textContent ?? "");
  }
  const contentAttr = el.getAttribute("content");
  if (contentAttr != null) {
    return decodeHtmlText(contentAttr);
  }
  return decodeHtmlText(el.textContent ?? "");
}

function attachProperty(
  properties: Record<string, Array<string | MicrodataItem>>,
  rawPropNames: string,
  value: string | MicrodataItem
): void {
  const names = rawPropNames.trim().split(/\s+/).filter(Boolean);
  for (const name of names) {
    if (FORBIDDEN_RECORD_KEYS.has(name)) continue;
    const existing = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (existing) {
      existing.push(value);
    } else {
      properties[name] = [value];
    }
  }
}

const MAX_MICRODATA_DEPTH = 64;
const MAX_MICRODATA_SCOPES = 500;

function processScopeElement(
  el: DomElement,
  properties: Record<string, Array<string | MicrodataItem>>,
  nestedScopes: Set<DomElement>,
  visitedEls: Set<DomElement>,
  activeScopes: Set<DomElement>,
  scopeBudget: { count: number },
  doc: DomDocument,
  baseUrl?: string
): void {
  if (visitedEls.has(el)) return;
  visitedEls.add(el);

  const itemprop = el.getAttribute("itemprop");
  const isScope = el.getAttribute("itemscope") !== null;

  if (isScope) {
    if (!itemprop) {
      // Top-level descendant itemscope without itemprop: leave for outer loop.
      return;
    }
    if (
      activeScopes.has(el) ||
      activeScopes.size >= MAX_MICRODATA_DEPTH ||
      scopeBudget.count >= MAX_MICRODATA_SCOPES
    ) {
      return;
    }
    nestedScopes.add(el);
    const childItem = parseMicrodataScope(
      el,
      nestedScopes,
      activeScopes,
      scopeBudget,
      doc,
      baseUrl
    );
    attachProperty(properties, itemprop, childItem);
    return;
  }

  if (itemprop) {
    const value = readMicrodataPrimitiveValue(el, baseUrl);
    if (value) {
      attachProperty(properties, itemprop, value);
    }
  }

  collectScopeProperties(
    el,
    properties,
    nestedScopes,
    visitedEls,
    activeScopes,
    scopeBudget,
    doc,
    baseUrl
  );
}

function collectScopeProperties(
  parentEl: DomElement,
  properties: Record<string, Array<string | MicrodataItem>>,
  nestedScopes: Set<DomElement>,
  visitedEls: Set<DomElement>,
  activeScopes: Set<DomElement>,
  scopeBudget: { count: number },
  doc: DomDocument,
  baseUrl?: string
): void {
  for (const node of Array.from(parentEl.childNodes)) {
    if (node.nodeType !== 1) continue;
    processScopeElement(
      node as DomElement,
      properties,
      nestedScopes,
      visitedEls,
      activeScopes,
      scopeBudget,
      doc,
      baseUrl
    );
  }
}

function parseMicrodataScope(
  scopeEl: DomElement,
  nestedScopes: Set<DomElement>,
  activeScopes: Set<DomElement>,
  scopeBudget: { count: number },
  doc: DomDocument,
  baseUrl?: string
): MicrodataItem {
  scopeBudget.count++;
  const rawType = scopeEl.getAttribute("itemtype") ?? "";
  const type = rawType.trim().split(/\s+/).filter(Boolean);
  const rawId = scopeEl.getAttribute("itemid");
  const id = rawId ? resolveMaybeRelativeUrl(rawId, baseUrl) : null;
  const properties = Object.create(null) as Record<string, Array<string | MicrodataItem>>;
  const visitedEls = new Set<DomElement>([scopeEl]);

  activeScopes.add(scopeEl);
  try {
    collectScopeProperties(
      scopeEl,
      properties,
      nestedScopes,
      visitedEls,
      activeScopes,
      scopeBudget,
      doc,
      baseUrl
    );

    const itemref = scopeEl.getAttribute("itemref");
    if (itemref) {
      const refIds = itemref.trim().split(/\s+/).filter(Boolean);
      for (const refId of refIds) {
        const refEl = doc.getElementById(refId);
        if (refEl) {
          processScopeElement(
            refEl,
            properties,
            nestedScopes,
            visitedEls,
            activeScopes,
            scopeBudget,
            doc,
            baseUrl
          );
        }
      }
    }
  } finally {
    activeScopes.delete(scopeEl);
  }

  return { type, id, properties };
}

/**
 * Extracts HTML Microdata (`itemscope`, `itemtype`, `itemprop`) trees from HTML or a DomDocument.
 */
export function extractMicrodataItems(
  htmlOrDoc: string | DomDocument,
  baseUrl?: string
): MicrodataItem[] {
  const doc = typeof htmlOrDoc === "string" ? parseHtmlDocument(htmlOrDoc) : htmlOrDoc;
  const allScopes = Array.from(doc.querySelectorAll("[itemscope]"));
  const nestedScopes = new Set<DomElement>();
  const activeScopes = new Set<DomElement>();
  const scopeBudget = { count: 0 };
  const items: MicrodataItem[] = [];

  for (const scopeEl of allScopes) {
    if (nestedScopes.has(scopeEl) || scopeEl.getAttribute("itemprop") !== null) continue;
    if (scopeBudget.count >= MAX_MICRODATA_SCOPES) break;
    items.push(parseMicrodataScope(scopeEl, nestedScopes, activeScopes, scopeBudget, doc, baseUrl));
  }

  return items;
}
