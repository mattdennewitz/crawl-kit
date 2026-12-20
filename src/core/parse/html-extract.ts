import {
  type DomDocument,
  type DomElement,
  type DomNode,
  parseHtmlDocument,
  parseReadableHtml,
} from "./dom.js";
import { decodeHtmlEntities, decodeHtmlText } from "./entities.js";

export interface ExtractedDocument<TLink = never> {
  title: string;
  author: string | null;
  excerpt: string | null;
  markdown: string;
  wordCount: number;
  links: TLink[];
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

function htmlNodeToMarkdown(node: DomNode, transformHref?: (href: string) => string): string {
  if (node.nodeType === 3) {
    return collapseWhitespace(node.textContent ?? "");
  }
  if (node.nodeType !== 1) return "";

  const el = node as DomElement;
  const tag = el.tagName.toLowerCase();
  if (
    tag === "script" ||
    tag === "style" ||
    tag === "noscript" ||
    tag === "svg" ||
    tag === "head" ||
    tag === "title" ||
    tag === "template"
  ) {
    return "";
  }

  const childrenMd = Array.from(el.childNodes)
    .map((child) => htmlNodeToMarkdown(child, transformHref))
    .join("");

  switch (tag) {
    case "h1":
      return `\n# ${childrenMd.trim()}\n\n`;
    case "h2":
      return `\n## ${childrenMd.trim()}\n\n`;
    case "h3":
      return `\n### ${childrenMd.trim()}\n\n`;
    case "h4":
    case "h5":
    case "h6":
      return `\n#### ${childrenMd.trim()}\n\n`;
    case "p": {
      const inner = childrenMd.trim();
      return inner ? `${inner}\n\n` : "";
    }
    case "br":
      return "\n";
    case "hr":
      return "\n---\n\n";
    case "blockquote": {
      const lines = childrenMd
        .trim()
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      return `\n${lines}\n\n`;
    }
    case "strong":
    case "b": {
      const inner = childrenMd.trim();
      return inner ? `**${inner}**` : "";
    }
    case "em":
    case "i": {
      const inner = childrenMd.trim();
      return inner ? `*${inner}*` : "";
    }
    case "a": {
      const href = el.getAttribute("href");
      const label = childrenMd.trim();
      if (!href || !label) return label;
      const cleanHref = transformHref ? transformHref(href) : href;
      return `[${label}](${cleanHref})`;
    }
    case "ul":
    case "ol":
      return `\n${childrenMd}\n`;
    case "li": {
      const inner = childrenMd.trim();
      return inner ? `- ${inner}\n` : "";
    }
    case "pre":
    case "code": {
      const inner = (el.textContent ?? "").trim();
      return inner ? `\`${inner}\`` : "";
    }
    default:
      return childrenMd;
  }
}

const DEFAULT_DROP_BLOCK_TAGS = ["script", "style", "noscript", "svg", "template"] as const;
const RAWTEXT_DROP_TAGS = new Set(["script", "style", "noscript", "title"]);
const NESTABLE_DROP_TAGS = new Set(["svg", "template", "nav", "header", "footer"]);

/**
 * Lowercases ASCII letters (`A`-`Z`) only, preserving exact 1:1 UTF-16 string indices
 * (unlike `String.prototype.toLowerCase()`, which expands `İ` `U+0130` to 2 code units).
 */
export function toAsciiLowerCase(input: string): string {
  return /[A-Z]/.test(input)
    ? input.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32))
    : input;
}

function isTagBoundaryChar(ch: string | undefined): boolean {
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

function isHtmlTagStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    ch === "/" ||
    ch === "!" ||
    ch === "?"
  );
}

function isWhitespaceAt(str: string, index: number): boolean {
  const code = str.charCodeAt(index);
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return /\s/.test(str[index] as string);
}

function isAttrNameStopChar(str: string, index: number): boolean {
  const code = str.charCodeAt(index);
  if (code < 128) {
    return (
      code === 32 ||
      (code >= 9 && code <= 13) ||
      code === 61 || // '='
      code === 47 || // '/'
      code === 62 // '>'
    );
  }
  return /\s/.test(str[index] as string);
}

function isUnquotedValueStopChar(str: string, index: number): boolean {
  const code = str.charCodeAt(index);
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13) || code === 62;
  }
  return /\s/.test(str[index] as string);
}

/**
 * Finds the closing `>` of an HTML tag starting at `startPos` (after `<`),
 * respecting single- and double-quoted attribute values in linear time without
 * entering quote mode on apostrophes inside unquoted attribute values.
 */
export function findHtmlTagEnd(
  html: string,
  startPos: number,
  quoteState?: { noDoubleQuote: boolean; noSingleQuote: boolean }
): number {
  const len = html.length;
  let p = startPos;

  // Skip leading tag name (or optional `/` on closing tag) up to first boundary.
  while (p < len && !isTagBoundaryChar(html[p])) {
    p++;
  }

  while (p < len) {
    while (p < len && (html.charCodeAt(p) === 47 || isWhitespaceAt(html, p))) {
      p++;
    }
    if (p >= len) break;
    if (html.charCodeAt(p) === 62) return p;

    // Scan attribute name
    while (p < len && !isAttrNameStopChar(html, p)) {
      p++;
    }
    while (p < len && isWhitespaceAt(html, p)) {
      p++;
    }

    if (html.charCodeAt(p) === 61) {
      p++;
      while (p < len && isWhitespaceAt(html, p)) {
        p++;
      }
      const ch = html[p];
      if (
        (ch === '"' && !quoteState?.noDoubleQuote) ||
        (ch === "'" && !quoteState?.noSingleQuote)
      ) {
        const closeQuote = html.indexOf(ch, p + 1);
        if (closeQuote === -1) {
          if (quoteState) {
            if (ch === '"') quoteState.noDoubleQuote = true;
            else quoteState.noSingleQuote = true;
            return html.indexOf(">", p + 1);
          }
          return -1;
        }
        p = closeQuote + 1;
      } else {
        while (p < len && !isUnquotedValueStopChar(html, p)) {
          p++;
        }
      }
    }
  }

  return -1;
}

/**
 * Extracts a single attribute value from an already-sliced HTML opening tag (e.g. `<meta ...>`),
 * parsing attributes linearly so attribute-like substrings inside other attribute values are ignored.
 */
export function extractHtmlTagAttribute(tag: string, targetAttrName: string): string | null {
  const target = targetAttrName.toLowerCase();
  const len = tag.length;
  let p = 0;

  // Skip leading `<` and tag name.
  if (tag.charCodeAt(p) === 60) p++;
  while (p < len && !isTagBoundaryChar(tag[p])) p++;

  while (p < len) {
    while (p < len && (tag.charCodeAt(p) === 47 || isWhitespaceAt(tag, p))) p++;
    if (p >= len || tag.charCodeAt(p) === 62) break;

    const nameStart = p;
    while (p < len && !isAttrNameStopChar(tag, p)) p++;
    const attrName = tag.slice(nameStart, p).toLowerCase();
    if (!attrName) {
      p++;
      continue;
    }

    while (p < len && isWhitespaceAt(tag, p)) p++;
    let value = "";
    if (tag.charCodeAt(p) === 61) {
      p++;
      while (p < len && isWhitespaceAt(tag, p)) p++;
      const quote = tag[p];
      if (quote === '"' || quote === "'") {
        p++;
        const valStart = p;
        const valEnd = tag.indexOf(quote, p);
        if (valEnd === -1) {
          value = tag.slice(valStart);
          p = len;
        } else {
          value = tag.slice(valStart, valEnd);
          p = valEnd + 1;
        }
      } else {
        const valStart = p;
        while (p < len && !isUnquotedValueStopChar(tag, p)) p++;
        value = tag.slice(valStart, p);
      }
    }

    if (attrName === target) {
      return value;
    }
  }

  return null;
}

function findRawTextClose(lower: string, html: string, tag: string, fromPos: number): number {
  const closeNeedle = `</${tag}`;
  let searchPos = fromPos;
  while (searchPos < html.length) {
    const closeStart = lower.indexOf(closeNeedle, searchPos);
    if (closeStart === -1) return -1;
    if (isTagBoundaryChar(lower[closeStart + closeNeedle.length])) {
      const endBracket = html.indexOf(">", closeStart + closeNeedle.length);
      return endBracket === -1 ? html.length - 1 : endBracket;
    }
    searchPos = closeStart + closeNeedle.length;
  }
  return -1;
}

function findMatchingBlockClose(
  html: string,
  lower: string,
  tag: string,
  fromPos: number,
  quoteState: { noDoubleQuote: boolean; noSingleQuote: boolean }
): number {
  const len = html.length;
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}`;

  if (!NESTABLE_DROP_TAGS.has(tag)) {
    return findRawTextClose(lower, html, tag, fromPos);
  }

  let depth = 1;
  let searchPos = fromPos;
  while (searchPos < len) {
    const nextLt = html.indexOf("<", searchPos);
    if (nextLt === -1) return -1;

    if (!isHtmlTagStartChar(html[nextLt + 1])) {
      searchPos = nextLt + 1;
      continue;
    }

    if (html.startsWith("<!--", nextLt)) {
      const commentEnd = html.indexOf("-->", nextLt + 4);
      if (commentEnd === -1) return -1;
      searchPos = commentEnd + 3;
      continue;
    }

    if (
      lower.startsWith(closeNeedle, nextLt) &&
      isTagBoundaryChar(lower[nextLt + closeNeedle.length])
    ) {
      const endBracket = findHtmlTagEnd(html, nextLt + closeNeedle.length, quoteState);
      depth--;
      if (depth === 0) {
        return endBracket === -1 ? len - 1 : endBracket;
      }
      searchPos = endBracket === -1 ? len : endBracket + 1;
      continue;
    }

    if (
      lower.startsWith(openNeedle, nextLt) &&
      isTagBoundaryChar(lower[nextLt + openNeedle.length])
    ) {
      const endBracket = findHtmlTagEnd(html, nextLt + openNeedle.length, quoteState);
      if (endBracket === -1) return -1;
      const isSelfClosing = tag === "svg" && html[endBracket - 1] === "/";
      if (!isSelfClosing) {
        depth++;
      }
      searchPos = endBracket + 1;
      continue;
    }

    // Skip nested rawtext blocks (e.g. `<script>`/`<style>` inside `<nav>` or `<footer>`)
    let nestedRawTag: string | null = null;
    for (const rawTag of RAWTEXT_DROP_TAGS) {
      if (
        lower.startsWith(`<${rawTag}`, nextLt) &&
        isTagBoundaryChar(lower[nextLt + 1 + rawTag.length])
      ) {
        nestedRawTag = rawTag;
        break;
      }
    }
    const endBracket = findHtmlTagEnd(html, nextLt + 1, quoteState);
    if (endBracket === -1) return -1;
    if (nestedRawTag) {
      const rawCloseEnd = findRawTextClose(lower, html, nestedRawTag, endBracket + 1);
      if (rawCloseEnd === -1) return -1;
      searchPos = rawCloseEnd + 1;
      continue;
    }

    searchPos = endBracket + 1;
  }

  return -1;
}

/**
 * Strips HTML tags and ignored block elements (`<script>`, `<style>`, etc.) in guaranteed
 * O(N) linear time without backtracking regexes.
 */
export function stripHtmlToText(
  html: string,
  dropBlockTags: readonly string[] = DEFAULT_DROP_BLOCK_TAGS
): string {
  if (!html) return "";
  const lower = toAsciiLowerCase(html);
  const normalizedDropTags = dropBlockTags.map((t) => toAsciiLowerCase(t));
  const parts: string[] = [];
  const quoteState = { noDoubleQuote: false, noSingleQuote: false };
  const unclosedTags = new Set<string>();
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      parts.push(html.slice(i));
      break;
    }
    if (lt > i) {
      parts.push(html.slice(i, lt));
    }

    // Preserve literal `<` in text (e.g. "Tickets cost < $20" or "3 < 5").
    if (!isHtmlTagStartChar(html[lt + 1])) {
      parts.push("<");
      i = lt + 1;
      continue;
    }

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      if (commentEnd === -1) break;
      parts.push(" ");
      i = commentEnd + 3;
      continue;
    }

    let matchedBlockTag: string | null = null;
    for (const tag of normalizedDropTags) {
      if (lower.startsWith(`<${tag}`, lt) && isTagBoundaryChar(lower[lt + 1 + tag.length])) {
        matchedBlockTag = tag;
        break;
      }
    }

    const gt = findHtmlTagEnd(html, lt + 1, quoteState);
    if (gt === -1) {
      break;
    }

    if (matchedBlockTag) {
      // Self-closing foreign elements like `<svg ... />` should not drop the rest of the page.
      if (
        (matchedBlockTag === "svg" && html[gt - 1] === "/") ||
        unclosedTags.has(matchedBlockTag)
      ) {
        parts.push(" ");
        i = gt + 1;
        continue;
      }
      const closeEnd = findMatchingBlockClose(html, lower, matchedBlockTag, gt + 1, quoteState);
      parts.push(" ");
      if (closeEnd === -1) {
        unclosedTags.add(matchedBlockTag);
        // For unclosed rawtext/template/svg blocks, consume to EOF; for unclosed structural
        // chrome tags (nav/header/footer), only skip the opening tag so body text survives.
        if (
          RAWTEXT_DROP_TAGS.has(matchedBlockTag) ||
          matchedBlockTag === "svg" ||
          matchedBlockTag === "template"
        ) {
          break;
        }
        i = gt + 1;
        continue;
      }
      i = closeEnd + 1;
      continue;
    }

    parts.push(" ");
    i = gt + 1;
  }

  return parts.join("").replace(/\s+/g, " ").trim();
}

export function htmlToMarkdown(
  html: string,
  options: { transformHref?: (href: string) => string } = {}
): string {
  const doc = parseHtmlDocument(html);
  const raw = Array.from(doc.childNodes ?? [])
    .map((node) => htmlNodeToMarkdown(node, options.transformHref))
    .join("");
  return raw
    .replace(/(?:\u034f|\u00ad|\u200b|\u200c|\u200d|\ufeff)+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

const DEFAULT_CLEAN_DOM_SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "iframe",
  "head",
  "svg",
  "template",
]);

const CLEAN_DOM_BLOCK_TAGS = new Set([
  "p",
  "div",
  "br",
  "hr",
  "tr",
  "td",
  "th",
  "li",
  "option",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "table",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
  "blockquote",
  "pre",
  "dt",
  "dd",
  "caption",
  "figcaption",
]);

function collectCleanDomTextNodes(
  node: DomNode,
  parts: string[],
  skipTags: ReadonlySet<string>
): void {
  if (node.nodeType === 3) {
    const txt = (node.textContent ?? "").replace(/\s+/g, " ");
    if (txt) {
      parts.push(txt);
    }
    return;
  }
  if (node.nodeType !== 1) return;

  const el = node as DomElement;
  const tag = el.tagName.toLowerCase();
  if (skipTags.has(tag)) return;

  const isBlock = CLEAN_DOM_BLOCK_TAGS.has(tag);
  if (isBlock) parts.push("\n");
  for (const child of Array.from(el.childNodes)) {
    collectCleanDomTextNodes(child, parts, skipTags);
  }
  if (isBlock) parts.push("\n");
}

export interface ExtractCleanDomTextOptions {
  /** Override the tag names whose subtrees are skipped (defaults to script, style, noscript, iframe, head, svg, template). */
  skipTags?: readonly string[];
}

/**
 * Extracts clean, line-structured full-body text directly from a parsed DOM tree,
 * preserving block and table-cell boundaries while skipping non-visible tags.
 * Useful as a fallback for legacy table-based pages where Readability drops content.
 */
export function extractCleanDomText(
  htmlOrDoc: string | DomDocument,
  options: ExtractCleanDomTextOptions = {}
): string {
  if (typeof htmlOrDoc === "string" && !htmlOrDoc.trim()) {
    return "";
  }
  const doc = typeof htmlOrDoc === "string" ? parseHtmlDocument(htmlOrDoc) : htmlOrDoc;
  const skipTags = options.skipTags
    ? new Set(options.skipTags.map((t) => t.toLowerCase()))
    : DEFAULT_CLEAN_DOM_SKIP_TAGS;

  const parts: string[] = [];
  for (const child of Array.from(doc.childNodes ?? [])) {
    collectCleanDomTextNodes(child, parts, skipTags);
  }

  return decodeHtmlEntities(parts.join(""))
    .replace(/(?:\u034f|\u00ad|\u200b|\u200c|\u200d|\ufeff)+/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export interface ExtractDocumentOptions<TLink = never> {
  isFragment?: boolean;
  fallbackTitle?: string;
  extractLinks?: (doc: DomDocument, pageUrl: string) => TLink[];
  transformHref?: (href: string) => string;
}

/**
 * Extracts clean readable Markdown + optional domain-extracted links from a full HTML page
 * or an HTML fragment (e.g. RSS item or email body).
 */
export function extractDocumentFromHtml<TLink = never>(
  html: string,
  pageUrl: string,
  options: ExtractDocumentOptions<TLink> = {}
): ExtractedDocument<TLink> {
  const wrappedHtml = options.isFragment
    ? `<html><body><article>${html}</article></body></html>`
    : html;

  let title = options.fallbackTitle ? decodeHtmlText(options.fallbackTitle) : "";
  let author: string | null = null;
  let excerpt: string | null = null;
  let contentHtml = html;

  let links: TLink[] = [];
  if (options.isFragment) {
    if (options.extractLinks) {
      links = options.extractLinks(parseHtmlDocument(wrappedHtml), pageUrl);
    }
  } else {
    if (options.extractLinks) {
      links = options.extractLinks(parseHtmlDocument(wrappedHtml), pageUrl);
    }
    const { article } = parseReadableHtml(wrappedHtml);
    if (article) {
      title = decodeHtmlText(article.title ?? "") || title;
      author = article.byline ? decodeHtmlText(article.byline) || null : null;
      excerpt = article.excerpt ? decodeHtmlText(article.excerpt) || null : null;
      contentHtml = article.content || contentHtml;
    }
  }

  const markdown = htmlToMarkdown(contentHtml, { transformHref: options.transformHref });
  const wordCount = countWords(markdown);

  return {
    title: title || "Untitled",
    author,
    excerpt,
    markdown,
    wordCount,
    links,
  };
}

export interface ExtractLinksFromIndexOptions {
  patternRegex?: string;
  excludePathRegex?: RegExp;
  sameHostOnly?: boolean;
  requireArticleHeuristic?: boolean;
}

const DEFAULT_EXCLUDE_PATH_RE =
  /^\/(tag|category|author|page|search|wp-content|feed|about|contact)\b/i;

/**
 * Extracts candidate content links from an HTML index/listing page.
 */
export function extractLinksFromIndex(
  html: string,
  baseUrl: string,
  options: ExtractLinksFromIndexOptions = {}
): string[] {
  let compiled: RegExp | null = null;
  if (options.patternRegex) {
    try {
      compiled = new RegExp(options.patternRegex, "i");
    } catch {
      return [];
    }
  }

  const doc = parseHtmlDocument(html);
  const base = new URL(baseUrl);
  const anchors = Array.from(doc.querySelectorAll("a[href]"));
  const rawExclude = options.excludePathRegex ?? DEFAULT_EXCLUDE_PATH_RE;
  const excludePathRegex =
    rawExclude.global || rawExclude.sticky
      ? new RegExp(rawExclude.source, rawExclude.flags.replace(/[gy]/g, ""))
      : rawExclude;
  const sameHostOnly = options.sameHostOnly ?? true;
  const requireArticleHeuristic = options.requireArticleHeuristic ?? true;
  const seen = new Set<string>();
  const results: string[] = [];

  for (const a of anchors) {
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || href.startsWith("mailto:")) continue;

    let u: URL;
    try {
      u = new URL(href, baseUrl);
    } catch {
      continue;
    }

    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (sameHostOnly && u.hostname !== base.hostname) continue;
    if (u.pathname === "/" || u.pathname === base.pathname) continue;
    if (/\.(jpg|jpeg|png|gif|webp|svg|pdf|mp3|zip|css|js)$/i.test(u.pathname)) continue;
    if (excludePathRegex.test(u.pathname)) continue;

    u.hash = "";
    const abs = u.toString();
    if (compiled && !compiled.test(abs)) continue;

    if (requireArticleHeuristic && !compiled) {
      const segments = u.pathname.split("/").filter(Boolean);
      const lastSeg = segments[segments.length - 1] ?? "";
      if (segments.length < 2 && lastSeg.length < 12) continue;
    }

    if (!seen.has(abs)) {
      seen.add(abs);
      results.push(abs);
    }
  }

  return results;
}
