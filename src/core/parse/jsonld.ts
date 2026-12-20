import type { DomDocument } from "./dom.js";
import { extractHtmlTagAttribute, findHtmlTagEnd, toAsciiLowerCase } from "./html-extract.js";

export interface JsonLdNode {
  "@type"?: string | string[];
  "@graph"?: JsonLdNode[];
  [key: string]: unknown;
}

export interface FlattenJsonLdOptions {
  nestedKeys?: readonly string[];
  maxDepth?: number;
}

/**
 * Recursively flattens JSON-LD arrays, `@graph` containers, and optional nested
 * object keys (e.g. `mainEntity`, `inAlbum`) into a flat list of nodes.
 */
export function flattenJsonLdNodes(
  input: unknown,
  options: FlattenJsonLdOptions = {},
  depth = 0
): JsonLdNode[] {
  const maxDepth = options.maxDepth ?? 6;
  if (!input || typeof input !== "object" || depth > maxDepth) return [];
  if (Array.isArray(input)) {
    return input.flatMap((item) => flattenJsonLdNodes(item, options, depth + 1));
  }
  const node = input as JsonLdNode;
  const out: JsonLdNode[] = [node];
  if (Array.isArray(node["@graph"])) {
    out.push(...flattenJsonLdNodes(node["@graph"], options, depth + 1));
  }
  if (options.nestedKeys) {
    for (const key of options.nestedKeys) {
      if (node[key]) {
        out.push(...flattenJsonLdNodes(node[key], options, depth + 1));
      }
    }
  }
  return out;
}

function cleanJsonLdScriptBody(raw: string): string {
  let text = raw.trim();
  for (let i = 0; i < 2; i++) {
    const next = text
      .replace(/^(?:<!--\s*|\/\/\s*<!\[CDATA\[|\/\*\s*<!\[CDATA\[\s*\*\/|<!\[CDATA\[)\s*/i, "")
      .replace(/\s*(?:(?:\/\/\s*)?-->|\/\/\s*\]\]>|\/\*\s*\]\]>\s*\*\/|\]\]>)\s*$/i, "")
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

function stripSchemaOrgPrefix(rawType: string): string {
  return rawType
    .trim()
    .replace(/^https?:\/\/(?:www\.)?schema\.org\//i, "")
    .replace(/^schema:/i, "");
}

function isScriptTagBoundary(ch: string | undefined): boolean {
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

function isHtmlTagStart(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "/" ||
    ch === "!" ||
    ch === "?"
  );
}

function extractJsonLdScriptBodiesFromHtml(html: string): string[] {
  if (!/ld\+json/i.test(html)) return [];
  const lower = toAsciiLowerCase(html);
  const bodies: string[] = [];
  const quoteState = { noDoubleQuote: false, noSingleQuote: false };
  const len = html.length;
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) break;

    if (!isHtmlTagStart(html[lt + 1])) {
      pos = lt + 1;
      continue;
    }

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
      continue;
    }

    if (lower.startsWith("<script", lt) && isScriptTagBoundary(lower[lt + 7])) {
      const gt = findHtmlTagEnd(html, lt + 7, quoteState);
      if (gt === -1) break;

      const openTag = html.slice(lt, gt + 1);
      const isSelfClosing = html[gt - 1] === "/";
      if (isSelfClosing) {
        pos = gt + 1;
        continue;
      }

      let closeStart = -1;
      let closeEnd = -1;
      let searchPos = gt + 1;
      while (searchPos < len) {
        const idx = lower.indexOf("</script", searchPos);
        if (idx === -1) break;
        if (isScriptTagBoundary(lower[idx + 8])) {
          const endBracket = html.indexOf(">", idx + 8);
          closeStart = idx;
          closeEnd = endBracket === -1 ? len - 1 : endBracket;
          break;
        }
        searchPos = idx + 8;
      }

      const typeAttr = (extractHtmlTagAttribute(openTag, "type") ?? "").trim();
      if (/^application\/ld\+json\b/i.test(typeAttr) && closeStart !== -1) {
        bodies.push(html.slice(gt + 1, closeStart));
      }

      if (closeEnd === -1) break;
      pos = closeEnd + 1;
      continue;
    }

    const otherGt = findHtmlTagEnd(html, lt + 1, quoteState);
    if (otherGt === -1) break;
    pos = otherGt + 1;
  }

  return bodies;
}

function escapeControlCharsInJsonStrings(raw: string): string {
  let inString = false;
  let escaped = false;
  let lastFlush = 0;
  const parts: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (!inString) {
      if (code === 34) {
        inString = true;
      }
      continue;
    }

    if (code < 0x20) {
      let replacement: string;
      switch (code) {
        case 0x08:
          replacement = "\\b";
          break;
        case 0x09:
          replacement = "\\t";
          break;
        case 0x0a:
          replacement = "\\n";
          break;
        case 0x0c:
          replacement = "\\f";
          break;
        case 0x0d:
          replacement = "\\r";
          break;
        default:
          replacement = `\\u${code.toString(16).padStart(4, "0")}`;
          break;
      }
      if (i > lastFlush) {
        parts.push(raw.slice(lastFlush, i));
      }
      if (escaped) {
        parts.push(`\\${replacement}`);
        escaped = false;
      } else {
        parts.push(replacement);
      }
      lastFlush = i + 1;
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (code === 92) {
      escaped = true;
      continue;
    }

    if (code === 34) {
      inString = false;
    }
  }

  if (parts.length === 0) return raw;
  parts.push(raw.slice(lastFlush));
  return parts.join("");
}

/**
 * Internal helper shared with `structured-data.ts`: strips CDATA/comment wrappers and parses
 * a JSON-LD script body, repairing unescaped control characters inside strings on failure.
 * Returns `undefined` when empty or unparseable (`JSON.parse` never returns `undefined`).
 */
export function parseJsonLdScriptBody(body: string): unknown {
  const raw = cleanJsonLdScriptBody(body);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    const repaired = escapeControlCharsInJsonStrings(raw);
    if (repaired === raw) return undefined;
    try {
      return JSON.parse(repaired);
    } catch {
      return undefined;
    }
  }
}

/**
 * Extracts and flattens all valid `<script type="application/ld+json">` nodes from HTML or a DomDocument.
 * Repairs unescaped control characters (such as raw newlines) inside JSON string literals when strict `JSON.parse` fails.
 */
export function extractJsonLdNodes(
  htmlOrDoc: string | DomDocument,
  options: FlattenJsonLdOptions = {}
): JsonLdNode[] {
  const nodes: JsonLdNode[] = [];
  const rawBodies: string[] = [];

  if (typeof htmlOrDoc === "string") {
    rawBodies.push(...extractJsonLdScriptBodiesFromHtml(htmlOrDoc));
  } else {
    const scripts = Array.from(htmlOrDoc.querySelectorAll("script[type]"));
    for (const script of scripts) {
      const typeAttr = (script.getAttribute("type") ?? "").trim();
      if (!/^application\/ld\+json\b/i.test(typeAttr)) continue;
      rawBodies.push(script.textContent ?? "");
    }
  }

  for (const body of rawBodies) {
    const parsed = parseJsonLdScriptBody(body);
    if (parsed === undefined) continue;
    nodes.push(...flattenJsonLdNodes(parsed, options));
  }

  return nodes;
}

export function getJsonLdTypes(node: JsonLdNode): string[] {
  const rawType = node["@type"];
  if (Array.isArray(rawType)) {
    return rawType.filter((t): t is string => typeof t === "string");
  }
  if (typeof rawType === "string") {
    return [rawType];
  }
  return [];
}

/**
 * Filters flattened JSON-LD nodes whose `@type` matches a RegExp or explicit list of type names.
 */
export function findJsonLdByTypes(
  nodes: JsonLdNode[],
  matcher: RegExp | readonly string[]
): JsonLdNode[] {
  const safeRegex =
    matcher instanceof RegExp
      ? new RegExp(matcher.source, matcher.flags.replace(/[gy]/g, ""))
      : null;
  const targetSet = Array.isArray(matcher)
    ? new Set(matcher.map((s) => stripSchemaOrgPrefix(s).toLowerCase()))
    : null;

  return nodes.filter((node) => {
    const types = getJsonLdTypes(node);
    if (types.length === 0) return false;
    if (safeRegex) {
      return types.some((t) => {
        const normalized = stripSchemaOrgPrefix(t);
        return safeRegex.test(normalized) || (normalized !== t && safeRegex.test(t));
      });
    }
    return types.some((t) => {
      const normalized = stripSchemaOrgPrefix(t).toLowerCase();
      return targetSet?.has(normalized) || targetSet?.has(t.toLowerCase());
    });
  });
}
