import { Readability } from "@mozilla/readability";
import { parseHTML } from "#linkedom";
import type { DomDocument, DomElement, DomNode, ReadableArticle } from "./dom-types.js";

export type { DomDocument, DomElement, DomNode, ReadableArticle };

/**
 * Parses an HTML string via linkedom into a typed DomDocument wrapper,
 * avoiding scattered DOM type assertions across content and email modules.
 */
export function parseHtmlDocument(html: string): DomDocument {
  const { document } = parseHTML(html);
  return {
    childNodes: Array.from(document.childNodes) as DomNode[],
    querySelectorAll(selector: string) {
      return Array.from(document.querySelectorAll(selector)) as DomElement[];
    },
    getElementById(id: string) {
      return document.getElementById(id) as DomElement | null;
    },
  };
}

/**
 * Parses an HTML string and runs Mozilla Readability to extract the main editorial body.
 */
export function parseReadableHtml(html: string): {
  document: DomDocument;
  article: ReadableArticle | null;
} {
  const { document } = parseHTML(html);
  const wrapped: DomDocument = {
    childNodes: Array.from(document.childNodes) as DomNode[],
    querySelectorAll(selector: string) {
      return Array.from(document.querySelectorAll(selector)) as DomElement[];
    },
    getElementById(id: string) {
      return document.getElementById(id) as DomElement | null;
    },
  };

  let article: ReadableArticle | null = null;
  try {
    const reader = new Readability(document);
    article = reader.parse();
  } catch {
    article = null;
  }

  return { document: wrapped, article };
}
