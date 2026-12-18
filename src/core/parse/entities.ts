import { decodeHTMLStrict } from "entities/decode";

/**
 * Strictly decodes semicolon-terminated HTML5 named, decimal, and hexadecimal entities
 * (up to 2 passes to resolve double-encoded strings such as `&amp;#038;`),
 * preserving newlines and whitespace while leaving bare ampersands and query strings intact.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  let out = input;
  for (let i = 0; i < 2; i++) {
    const next = decodeHTMLStrict(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Decodes HTML entities and collapses all whitespace (including non-breaking spaces
 * from `&nbsp;` / `&#160;`) into single spaces, trimming leading and trailing whitespace.
 */
export function decodeHtmlText(input: string): string {
  if (!input) return "";
  return decodeHtmlEntities(input).replace(/\s+/g, " ").trim();
}
