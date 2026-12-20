const CONTENT_TYPE_CHARSET_RE = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i;
const XML_ENCODING_RE = /<\?xml\b[^>]{0,200}\bencoding=["']([a-z0-9._-]+)["']/i;
const META_CHARSET_RE = /<meta\b[^>]{0,200}\bcharset=["']?\s*([a-z0-9._-]+)/i;
const META_HTTP_EQUIV_CHARSET_RE =
  /<meta\b[^>]{0,200}\bhttp-equiv=["']?content-type["']?[^>]{0,200}\bcontent=["'][^"']*charset\s*=\s*([a-z0-9._-]+)/i;
const META_CONTENT_FIRST_CHARSET_RE =
  /<meta\b[^>]{0,200}\bcontent=["'][^"']*charset\s*=\s*([a-z0-9._-]+)[^"']*["'][^>]{0,200}\bhttp-equiv=["']?content-type["']?/i;

const SNIFF_BYTE_LIMIT = 2048;
const UTF8_DECODER = new TextDecoder("utf-8");
const LATIN1_DECODER = new TextDecoder("latin1");

/**
 * Extracts a normalized charset label from an HTTP `Content-Type` header, or `null` if absent.
 */
export function parseCharsetFromContentType(contentType: string | null | undefined): string | null {
  if (!contentType) return null;
  const match = contentType.match(CONTENT_TYPE_CHARSET_RE);
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim().toLowerCase();
  return raw || null;
}

/**
 * Sniffs an encoding label from the leading bytes of an HTML or XML document
 * (`<?xml encoding="...">`, `<meta charset="...">`, or `<meta http-equiv="Content-Type">`).
 */
export function sniffHtmlOrXmlCharset(bytes: Uint8Array, contentType?: string): string | null {
  const sampleLen = Math.min(bytes.byteLength, SNIFF_BYTE_LIMIT);
  if (sampleLen === 0) return null;

  const head = LATIN1_DECODER.decode(
    sampleLen === bytes.byteLength ? bytes : bytes.subarray(0, sampleLen)
  );

  const lowerType = (contentType ?? "").toLowerCase();
  const isXml = lowerType.includes("xml") || head.trimStart().startsWith("<?xml");
  if (isXml) {
    const xmlMatch = head.match(XML_ENCODING_RE);
    if (xmlMatch?.[1]) {
      return xmlMatch[1].trim().toLowerCase();
    }
  }

  if (!lowerType || lowerType.includes("html")) {
    const metaMatch =
      head.match(META_CHARSET_RE) ??
      head.match(META_HTTP_EQUIV_CHARSET_RE) ??
      head.match(META_CONTENT_FIRST_CHARSET_RE);
    if (metaMatch?.[1]) {
      return metaMatch[1].trim().toLowerCase();
    }
  }

  return null;
}

function detectBomCharset(bytes: Uint8Array): "utf-8" | "utf-16be" | "utf-16le" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return "utf-16be";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return "utf-16le";
  }
  return null;
}

function tryDecodeWithLabel(bytes: Uint8Array, label: string): string | null {
  if (label === "utf-8" || label === "utf8") {
    return UTF8_DECODER.decode(bytes);
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Decodes HTTP response bytes using BOM detection, `Content-Type` charset, HTML/XML
 * meta-tag sniffing, and a safe UTF-8 fallback when the encoding label is absent or unknown.
 */
export function decodeResponseBytes(bytes: Uint8Array, contentType?: string): string {
  if (bytes.byteLength === 0) return "";

  const bomLabel = detectBomCharset(bytes);
  if (bomLabel) {
    return tryDecodeWithLabel(bytes, bomLabel) ?? UTF8_DECODER.decode(bytes);
  }

  const headerLabel = parseCharsetFromContentType(contentType);
  if (headerLabel) {
    const decoded = tryDecodeWithLabel(bytes, headerLabel);
    if (decoded !== null) return decoded;
  }

  const sniffedLabel = sniffHtmlOrXmlCharset(bytes, contentType);
  if (sniffedLabel && sniffedLabel !== headerLabel) {
    const decoded = tryDecodeWithLabel(bytes, sniffedLabel);
    if (decoded !== null) return decoded;
  }

  return UTF8_DECODER.decode(bytes);
}
