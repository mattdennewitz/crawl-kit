import type { FetchResponse, Fetcher } from "../fetch/fetcher.js";
import { classifyBlockResponse } from "../fetch/waf.js";
import { type DomDocument, parseHtmlDocument } from "../parse/dom.js";
import { decodeHtmlText } from "../parse/entities.js";
import { countWords, stripHtmlToText } from "../parse/html-extract.js";
import { extractMetaTags } from "../parse/microdata.js";
import { extractStructuredData, findStructuredItemsByTypes } from "../parse/structured-data.js";
import { detectEmbeddedJsonHints, isLikelySpaShell } from "./base-probe.js";
import type { PageDataProbeResult, PageDataStrategy } from "./types.js";

const PAGE_CONTENT_DROP_TAGS = [
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "title",
  "nav",
  "header",
  "footer",
] as const;

export interface ProbePageDataOptions {
  staticFetcher: Fetcher;
  browserFetcher?: Fetcher;
  targetJsonLdTypes?: RegExp | readonly string[];
  targetMicrodataTypes?: RegExp | readonly string[];
}

const NEXT_DATA_BOILERPLATE_KEYS = new Set([
  "__N_SSP",
  "__N_SSG",
  "locale",
  "locales",
  "defaultLocale",
  "_sentryTraceData",
  "_sentryBaggage",
]);

const XHR_NOISE_URL_RE =
  /(?:google-analytics|googletagmanager|(?:^|[./])segment\.(?:com|io)|(?:^|[./])sentry\.io|onetrust|cookiebot|klaviyo|(?:^|[./])stripe\.com|doubleclick|\/cart\.js(?:\?|$)|\/localization(?:\b|\/|\?)|\/gtag\/)/i;

const JSONLD_METADATA_ONLY_KEYS = new Set(["@context", "@graph", "@location", "@source"]);

function hasNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === "object") return Object.keys(val).length > 0;
  return true;
}

function isSubstantiveJsonLdNode(node: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(node)) {
    if (JSONLD_METADATA_ONLY_KEYS.has(key)) continue;
    if (hasNonEmptyValue(value)) return true;
  }
  return false;
}

function hasNonEmptyWindowAssignment(html: string, varName: string): boolean {
  const escaped = varName.replace(/\./g, "\\.");
  const assignRe = new RegExp(`\\b${escaped}\\s*=(?!=)\\s*([^;\\n<]{0,64})`, "gi");
  const selfFallbackRe = new RegExp(
    `^${escaped}\\s*\\|\\|\\s*(?:\\{\\s*\\}|\\[\\s*\\]|null|undefined)(?:\\s*[;,)]|$)`,
    "i"
  );
  for (const match of html.matchAll(assignRe)) {
    const rhs = (match[1] ?? "").trim();
    if (!rhs) continue;
    if (/^(?:\{\s*\}|\[\s*\]|null|undefined|void\s+0|""|'')(?:\s*[;,)]|$)/i.test(rhs)) {
      continue;
    }
    if (selfFallbackRe.test(rhs)) {
      continue;
    }
    return true;
  }
  return false;
}

function hasSubstantiveEmbeddedJson(html: string, doc: DomDocument, hints: string[]): boolean {
  if (hints.includes("__NEXT_DATA__")) {
    const rawNext = doc.getElementById("__NEXT_DATA__")?.textContent?.trim();
    if (rawNext) {
      try {
        const parsed = JSON.parse(rawNext) as { props?: { pageProps?: unknown } };
        const pageProps = parsed?.props?.pageProps;
        if (pageProps && typeof pageProps === "object" && !Array.isArray(pageProps)) {
          for (const [k, v] of Object.entries(pageProps as Record<string, unknown>)) {
            if (!NEXT_DATA_BOILERPLATE_KEYS.has(k) && hasNonEmptyValue(v)) {
              return true;
            }
          }
        }
      } catch {
        // ignore invalid __NEXT_DATA__
      }
    }
  }

  if (hints.includes("__NUXT__")) {
    const rawNuxtData = doc.getElementById("__NUXT_DATA__")?.textContent?.trim();
    if (rawNuxtData) {
      try {
        const parsed = JSON.parse(rawNuxtData) as unknown;
        if (
          Array.isArray(parsed)
            ? parsed.length > 1
            : Boolean(parsed && typeof parsed === "object" && Object.keys(parsed).length > 0)
        ) {
          return true;
        }
      } catch {
        // ignore invalid __NUXT_DATA__
      }
    }
    if (hasNonEmptyWindowAssignment(html, "window.__NUXT__")) {
      return true;
    }
  }

  if (
    hints.includes("window.__INITIAL_STATE__") &&
    hasNonEmptyWindowAssignment(html, "window.__INITIAL_STATE__")
  ) {
    return true;
  }

  return false;
}

function countBucketItems(bucket: Record<string, Record<string, unknown>[]>): number {
  let count = 0;
  for (const list of Object.values(bucket)) {
    if (Array.isArray(list)) count += list.length;
  }
  return count;
}

function inspectHtmlSignals(
  html: string,
  pageUrl: string,
  options: Pick<ProbePageDataOptions, "targetJsonLdTypes" | "targetMicrodataTypes">
) {
  const doc = parseHtmlDocument(html);
  const structuredData = extractStructuredData(html, { doc, baseUrl: pageUrl });

  const jsonLdCount = options.targetJsonLdTypes
    ? findStructuredItemsByTypes(structuredData, options.targetJsonLdTypes).filter(
        (m) => m.source === "jsonld"
      ).length
    : structuredData.jsonld.filter((node) => isSubstantiveJsonLdNode(node)).length;

  const microMatcher = options.targetMicrodataTypes ?? options.targetJsonLdTypes;
  const microdataCount = microMatcher
    ? findStructuredItemsByTypes(structuredData, microMatcher).filter(
        (m) => m.source === "microdata" || m.source === "rdfa"
      ).length
    : countBucketItems(structuredData.microdata) + countBucketItems(structuredData.rdfa);

  const meta = extractMetaTags(doc, pageUrl);
  const embeddedJsonHints = detectEmbeddedJsonHints(html);
  const substantiveEmbeddedJson = hasSubstantiveEmbeddedJson(html, doc, embeddedJsonHints);
  const wordCount = countWords(decodeHtmlText(stripHtmlToText(html, PAGE_CONTENT_DROP_TAGS)));

  return {
    structuredData,
    jsonLdCount,
    microdataCount,
    meta,
    embeddedJsonHints,
    substantiveEmbeddedJson,
    wordCount,
    spaShell: isLikelySpaShell(html, wordCount),
  };
}

function pickStaticStrategy(signals: ReturnType<typeof inspectHtmlSignals>): PageDataStrategy {
  if (signals.jsonLdCount > 0) return "static_jsonld";
  if (signals.microdataCount > 0) return "static_microdata";
  if (signals.substantiveEmbeddedJson) {
    return "static_embedded_json";
  }
  if (!signals.spaShell && signals.wordCount >= 40) return "static_html";
  return "none";
}

function extractUsableJsonApiUrls(res: FetchResponse): string[] {
  const urls: string[] = [];
  for (const cap of res.capturedJsonResponses ?? []) {
    if (cap.status >= 400) continue;
    if (XHR_NOISE_URL_RE.test(cap.url)) continue;
    const trimmed = cap.body.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    try {
      JSON.parse(trimmed);
      if (!urls.includes(cap.url)) {
        urls.push(cap.url);
      }
    } catch {
      // ignore invalid JSON capture
    }
  }
  return urls;
}

/**
 * Probes a sample content/product page via static HTTP first to determine the cheapest
 * reliable extraction strategy, escalating to a single browser render (with XHR JSON capture)
 * only when static HTML lacks structured data or looks like an SPA shell.
 */
export async function probePageData(
  sampleUrl: string,
  options: ProbePageDataOptions
): Promise<PageDataProbeResult> {
  let staticRes: FetchResponse | null = null;
  try {
    staticRes = await options.staticFetcher.fetch({ url: sampleUrl, timeoutMs: 10_000 });
  } catch {
    staticRes = null;
  }

  const staticBlock = staticRes
    ? classifyBlockResponse(staticRes, { requestedUrl: sampleUrl })
    : null;

  if (staticRes && staticBlock?.blocked && !staticBlock.escalatable) {
    return {
      sampleUrl: staticRes.finalUrl,
      strategy: "none",
      tierUsed: staticRes.tierUsed,
      staticStatus: staticRes.status,
      requiresBrowser: false,
      jsonLdCount: 0,
      microdataCount: 0,
      wordCount: 0,
      embeddedJsonHints: [],
      discoveredJsonApiUrls: [],
      meta: null,
      structuredData: null,
      capturedJsonResponses: [],
    };
  }

  if (staticRes && staticRes.status < 400 && staticRes.body && !staticBlock?.blocked) {
    const signals = inspectHtmlSignals(staticRes.body, staticRes.finalUrl, options);
    const staticStrategy = pickStaticStrategy(signals);
    if (staticStrategy !== "none") {
      return {
        sampleUrl: staticRes.finalUrl,
        strategy: staticStrategy,
        tierUsed: staticRes.tierUsed,
        staticStatus: staticRes.status,
        requiresBrowser: false,
        jsonLdCount: signals.jsonLdCount,
        microdataCount: signals.microdataCount,
        wordCount: signals.wordCount,
        embeddedJsonHints: signals.embeddedJsonHints,
        discoveredJsonApiUrls: [],
        meta: signals.meta,
        structuredData: signals.structuredData,
        capturedJsonResponses: [],
      };
    }

    if (!options.browserFetcher) {
      return {
        sampleUrl: staticRes.finalUrl,
        strategy: "none",
        tierUsed: staticRes.tierUsed,
        staticStatus: staticRes.status,
        requiresBrowser: signals.spaShell,
        jsonLdCount: 0,
        microdataCount: 0,
        wordCount: signals.wordCount,
        embeddedJsonHints: signals.embeddedJsonHints,
        discoveredJsonApiUrls: [],
        meta: signals.meta,
        structuredData: signals.structuredData,
        capturedJsonResponses: [],
      };
    }
  }

  if (!options.browserFetcher) {
    return {
      sampleUrl,
      strategy: "none",
      tierUsed: staticRes?.tierUsed ?? "http",
      staticStatus: staticRes?.status ?? null,
      requiresBrowser: true,
      jsonLdCount: 0,
      microdataCount: 0,
      wordCount: 0,
      embeddedJsonHints: [],
      discoveredJsonApiUrls: [],
      meta: null,
      structuredData: null,
      capturedJsonResponses: [],
    };
  }

  let browserRes: FetchResponse | null = null;
  try {
    browserRes = await options.browserFetcher.fetch({
      url: sampleUrl,
      captureJsonResponses: true,
      timeoutMs: 30_000,
    });
  } catch {
    browserRes = null;
  }

  if (!browserRes) {
    return {
      sampleUrl,
      strategy: "none",
      tierUsed: staticRes?.tierUsed ?? "http",
      staticStatus: staticRes?.status ?? null,
      requiresBrowser: true,
      jsonLdCount: 0,
      microdataCount: 0,
      wordCount: 0,
      embeddedJsonHints: [],
      discoveredJsonApiUrls: [],
      meta: null,
      structuredData: null,
      capturedJsonResponses: [],
    };
  }

  const capturedJsonResponses = browserRes.capturedJsonResponses ?? [];
  const discoveredJsonApiUrls = extractUsableJsonApiUrls(browserRes);

  if (
    browserRes.status < 400 &&
    browserRes.body &&
    !classifyBlockResponse(browserRes, { requestedUrl: sampleUrl }).blocked
  ) {
    const bSignals = inspectHtmlSignals(browserRes.body, browserRes.finalUrl, options);
    let strategy: PageDataStrategy = "none";
    if (
      bSignals.jsonLdCount === 0 &&
      bSignals.microdataCount === 0 &&
      discoveredJsonApiUrls.length > 0
    ) {
      strategy = "browser_xhr_json";
    } else if (
      bSignals.jsonLdCount > 0 ||
      bSignals.microdataCount > 0 ||
      bSignals.wordCount >= 20
    ) {
      strategy = "browser_dom";
    }

    return {
      sampleUrl: browserRes.finalUrl,
      strategy,
      tierUsed: browserRes.tierUsed,
      staticStatus: staticRes?.status ?? null,
      requiresBrowser: true,
      jsonLdCount: bSignals.jsonLdCount,
      microdataCount: bSignals.microdataCount,
      wordCount: bSignals.wordCount,
      embeddedJsonHints: bSignals.embeddedJsonHints,
      discoveredJsonApiUrls,
      meta: bSignals.meta,
      structuredData: bSignals.structuredData,
      capturedJsonResponses,
    };
  }

  return {
    sampleUrl: browserRes.finalUrl,
    strategy: discoveredJsonApiUrls.length > 0 ? "browser_xhr_json" : "none",
    tierUsed: browserRes.tierUsed,
    staticStatus: staticRes?.status ?? null,
    requiresBrowser: true,
    jsonLdCount: 0,
    microdataCount: 0,
    wordCount: 0,
    embeddedJsonHints: [],
    discoveredJsonApiUrls,
    meta: null,
    structuredData: null,
    capturedJsonResponses,
  };
}
