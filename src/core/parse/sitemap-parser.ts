import { decodeHTMLStrict } from "entities/decode";

export interface RobotsTxtInfo {
  sitemaps: string[];
  crawlDelayMs: number | null;
}

/**
 * Extracts `Sitemap:` URLs and wildcard (`*`) `Crawl-delay:` from a `robots.txt` document.
 */
export function parseRobotsTxt(text: string, baseUrl: string): RobotsTxtInfo {
  const sitemaps: string[] = [];
  const seenSitemaps = new Set<string>();
  let crawlDelayMs: number | null = null;
  let activeAgents: string[] = [];
  let sawDirectiveInGroup = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, "").trim();
    if (!noComment) {
      activeAgents = [];
      sawDirectiveInGroup = false;
      continue;
    }

    const colonIdx = noComment.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = noComment.slice(0, colonIdx).trim().toLowerCase();
    const val = noComment.slice(colonIdx + 1).trim();

    if (key === "sitemap") {
      if (!val) continue;
      try {
        const parsed = new URL(val, baseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
        const abs = parsed.toString();
        if (!seenSitemaps.has(abs)) {
          seenSitemaps.add(abs);
          sitemaps.push(abs);
        }
      } catch {
        // ignore malformed sitemap URL
      }
      continue;
    }

    if (key === "user-agent") {
      if (sawDirectiveInGroup) {
        activeAgents = [];
        sawDirectiveInGroup = false;
      }
      if (val) activeAgents.push(val.toLowerCase());
      continue;
    }

    sawDirectiveInGroup = true;
    if (key === "crawl-delay" && activeAgents.includes("*") && crawlDelayMs === null) {
      const secs = Number.parseFloat(val);
      if (Number.isFinite(secs) && secs >= 0) {
        crawlDelayMs = Math.round(secs * 1000);
      }
    }
  }

  return { sitemaps, crawlDelayMs };
}

export interface SitemapUrlEntry {
  url: string;
  lastmod: string | null;
  changefreq: string | null;
  priority: number | null;
}

export interface SitemapIndexEntry {
  url: string;
  lastmod: string | null;
}

export type ParsedSitemap =
  | { kind: "index"; sitemaps: SitemapIndexEntry[] }
  | { kind: "urlset"; urls: SitemapUrlEntry[] };

function findTagClose(xml: string, startPos: number): number {
  let quote: string | null = null;
  for (let i = startPos; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findDeclarationClose(xml: string, startPos: number): number {
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let i = startPos; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (bracketDepth > 0 && ch === "<" && xml.startsWith("<!--", i)) {
      const commentEnd = xml.indexOf("-->", i + 4);
      if (commentEnd === -1) return -1;
      i = commentEnd + 2;
      continue;
    }
    if (bracketDepth > 0 && ch === "<" && xml[i + 1] === "?") {
      const piEnd = xml.indexOf("?>", i + 2);
      if (piEnd === -1) return -1;
      i = piEnd + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
    } else if (ch === ">" && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function parseTagNameParts(rawTagContent: string): {
  fullName: string;
  prefix: string;
  localName: string;
} {
  let end = 0;
  while (end < rawTagContent.length) {
    const ch = rawTagContent[end];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "/" || ch === ">") {
      break;
    }
    end++;
  }
  const fullName = rawTagContent.slice(0, end).toLowerCase();
  const colonIdx = fullName.lastIndexOf(":");
  if (colonIdx >= 0) {
    return {
      fullName,
      prefix: fullName.slice(0, colonIdx),
      localName: fullName.slice(colonIdx + 1),
    };
  }
  return { fullName, prefix: "", localName: fullName };
}

/**
 * Parses an XML `<sitemapindex>` or `<urlset>` document into typed entries using a
 * single-pass, tag-stack linear scanner to avoid building a multi-megabyte XML AST.
 */
export function parseSitemapXml(xml: string, sitemapUrl: string): ParsedSitemap {
  let kind: "index" | "urlset" | null = null;
  let rootPrefix = "";
  const sitemaps: SitemapIndexEntry[] = [];
  const urls: SitemapUrlEntry[] = [];

  const tagStack: string[] = [];
  const MAX_TAG_STACK_DEPTH = 64;
  let overflowDepth = 0;
  let inEntry = false;
  let loc = "";
  let lastmod = "";
  let changefreq = "";
  let priority = "";
  let activeField: "loc" | "lastmod" | "changefreq" | "priority" | null = null;
  let fieldParts: string[] = [];

  const resetEntry = () => {
    loc = "";
    lastmod = "";
    changefreq = "";
    priority = "";
    activeField = null;
    fieldParts = [];
  };

  const commitEntry = () => {
    const trimmedLoc = loc.trim();
    if (!trimmedLoc) return;
    try {
      const parsed = new URL(trimmedLoc, sitemapUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      const absUrl = parsed.toString();
      const cleanLastmod = lastmod.trim() || null;
      if (kind === "index") {
        sitemaps.push({ url: absUrl, lastmod: cleanLastmod });
      } else if (kind === "urlset") {
        const cleanChangefreq = changefreq.trim() || null;
        const priorityRaw = priority.trim();
        const priorityNum = priorityRaw ? Number(priorityRaw) : Number.NaN;
        urls.push({
          url: absUrl,
          lastmod: cleanLastmod,
          changefreq: cleanChangefreq,
          priority: Number.isFinite(priorityNum) ? priorityNum : null,
        });
      }
    } catch {
      // ignore invalid loc
    }
  };

  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;

    if (activeField && tagStack.length === 3 && lt > pos) {
      fieldParts.push(decodeHTMLStrict(xml.slice(pos, lt)));
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) break;
      if (activeField && tagStack.length === 3) {
        fieldParts.push(xml.slice(lt + 9, end));
      }
      pos = end + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) break;
      pos = end + 2;
      continue;
    }

    if (xml.startsWith("<!", lt)) {
      const end = findDeclarationClose(xml, lt + 2);
      if (end === -1) break;
      pos = end + 1;
      continue;
    }

    const gt = findTagClose(xml, lt + 1);
    if (gt === -1) break;

    const inner = xml.slice(lt + 1, gt);
    const trimmedInner = inner.trim();
    pos = gt + 1;

    if (!trimmedInner) continue;

    if (trimmedInner.startsWith("/")) {
      const { fullName, prefix, localName } = parseTagNameParts(trimmedInner.slice(1).trimStart());
      const isEntryClose =
        inEntry &&
        prefix === rootPrefix &&
        ((kind === "index" && localName === "sitemap") ||
          (kind === "urlset" && localName === "url"));
      if (overflowDepth > 0 && !isEntryClose) {
        overflowDepth--;
        continue;
      }
      if (isEntryClose) {
        overflowDepth = 0;
      }
      const matchIdx = tagStack.lastIndexOf(fullName);
      if (matchIdx === -1) {
        continue;
      }

      if (matchIdx === 2 && activeField && prefix === rootPrefix && localName === activeField) {
        const value = fieldParts.join("");
        if (activeField === "loc") loc = value;
        else if (activeField === "lastmod") lastmod = value;
        else if (activeField === "changefreq") changefreq = value;
        else if (activeField === "priority") priority = value;
        activeField = null;
        fieldParts = [];
      } else if (matchIdx === 1 && isEntryClose) {
        commitEntry();
        resetEntry();
        inEntry = false;
      } else if (matchIdx <= 2 && activeField) {
        activeField = null;
        fieldParts = [];
      }

      tagStack.length = matchIdx;
      continue;
    }

    const isSelfClosing = trimmedInner.endsWith("/");
    const { fullName, prefix, localName } = parseTagNameParts(trimmedInner);

    if (tagStack.length === 0 && kind === null) {
      if (localName === "sitemapindex") {
        kind = "index";
        rootPrefix = prefix;
      } else if (localName === "urlset") {
        kind = "urlset";
        rootPrefix = prefix;
      } else {
        throw new Error(`Unsupported or unrecognized sitemap format from ${sitemapUrl}`);
      }
      if (!isSelfClosing) {
        tagStack.push(fullName);
      }
      continue;
    }

    if (isSelfClosing) {
      continue;
    }

    if (
      tagStack.length === 1 &&
      overflowDepth === 0 &&
      prefix === rootPrefix &&
      ((kind === "index" && localName === "sitemap") || (kind === "urlset" && localName === "url"))
    ) {
      resetEntry();
      inEntry = true;
      tagStack.push(fullName);
      continue;
    }

    if (tagStack.length === 2 && overflowDepth === 0 && inEntry) {
      if (
        prefix === rootPrefix &&
        (localName === "loc" ||
          localName === "lastmod" ||
          (kind === "urlset" && (localName === "changefreq" || localName === "priority")))
      ) {
        activeField = localName;
        fieldParts = [];
      }
      tagStack.push(fullName);
      continue;
    }

    if (tagStack.length < MAX_TAG_STACK_DEPTH) {
      tagStack.push(fullName);
    } else {
      overflowDepth++;
    }
  }

  if (kind === "index") {
    return { kind: "index", sitemaps };
  }
  if (kind === "urlset") {
    return { kind: "urlset", urls };
  }

  throw new Error(`Unsupported or unrecognized sitemap format from ${sitemapUrl}`);
}
