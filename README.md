# `@mattdennewitz/crawl-kit`

Worker-safe primitives for fetching pages, probing sites and storefronts, extracting structured data and readable content, and running crawls on Cloudflare Workers.

`crawl-kit` runs identically in Cloudflare Workers (`workerd`), Node.js (>= 22), and ESM bundlers. It has zero Node built-in dependencies (`node:*`, `Buffer`, `process`, or `require`) and enforces SSRF, redirect, timeout, and response-size limits at the fetch layer.

---

## Install (GitHub Releases — no npm required)

Install pre-built `.tgz` release assets directly with `pnpm`, `npm`, or `yarn`:

```bash
pnpm add https://github.com/mattdennewitz/crawl-kit/releases/download/v0.1.0/crawl-kit-0.1.0.tgz
```

To upgrade, bump the version in the release URL in `package.json` and run `pnpm install`. Release archives include compiled ESM (`.js`) and TypeScript declarations (`.d.ts`) under `dist/`, so no registry publish or local build step is needed.

---

## Package Entrypoints

- **`@mattdennewitz/crawl-kit/core`** (default entrypoint `.`): Runtime-agnostic HTTP/SSRF fetchers, tiered escalation, site/feed/sitemap/store/page-data probes, HTML/XML/feed/structured-data parsers, crawl policy utilities, and Context.dev web search.
- **`@mattdennewitz/crawl-kit/cf`**: Cloudflare Workers operational helpers using structural `D1LikeDatabase`, `R2LikeBucket`, and `QueueLike` interfaces, a reference D1 schema (`CRAWL_OPS_SCHEMA_SQL`), atomic domain politeness, mutable URL recrawl tracking, daily budget accounting, gzipped R2 storage, and a Cloudflare Browser Rendering `/content` fetcher.

DOM parsing uses `#linkedom` conditional imports in `package.json#imports`, resolving `linkedom/worker` in Workers/ESM environments and `linkedom` in Node/CommonJS.

---

## Examples

### 1. Probing for firewalls, bot blocks, and JS-rendered pages

Before spending browser credits or parsing empty HTML, you can test whether a URL answers plain HTTP, triggers a firewall/challenge interstitial, or returns a client-rendered Single-Page Application (SPA) shell.

`isChallengeOrBlockedResponse` checks for `403`, `429`, and `503` status codes, Cloudflare challenge markers (`_cf_chl_opt`, `/cdn-cgi/challenge-platform/`, `"Attention Required! | Cloudflare"`, and `"Just a moment..."` challenge pages), Shopify `/password` storefront lockouts, and Akamai, DataDome, Sucuri, and PerimeterX block markers. `isLikelySpaShell` flags pages with fewer than 40 words of body text that also contain SPA root/hydration markers (`#root`, `#app`, `#__next`, `#__nuxt`, `<script type="module">`, `__NEXT_DATA__`, `__NUXT__`, or `window.__INITIAL_STATE__`).

```ts
import {
  createHttpFetcher,
  isChallengeOrBlockedResponse,
  isLikelySpaShell,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createHttpFetcher({ timeoutMs: 10_000 });
const res = await fetcher.fetch({ url: "https://example.org/products/widget" });

if (isChallengeOrBlockedResponse(res)) {
  console.log(`Blocked or challenged (HTTP ${res.status}) at ${res.finalUrl}`);
} else if (isLikelySpaShell(res.body)) {
  console.log("Static HTML looks like a client-rendered SPA shell; browser rendering needed");
} else {
  console.log(`Accessible via static HTTP (${res.status}), ${res.body.length} chars`);
}
```

When you want an automated probe that tries static HTTP first and only falls back to a headless browser when static HTML is blocked or lacks content, use `probePageData`. It reports which extraction `strategy` succeeded (`static_jsonld`, `static_microdata`, `static_embedded_json`, `static_html`, `browser_xhr_json`, `browser_dom`, or `none`), whether a browser was required, and any usable XHR/fetch JSON endpoints captured during rendering:

```ts
import { createCfBrowserFetcher } from "@mattdennewitz/crawl-kit/cf";
import {
  createHttpFetcher,
  createZyteFetcher,
  probePageData,
} from "@mattdennewitz/crawl-kit/core";

const staticFetcher = createHttpFetcher();

// Option A: Cloudflare Browser Rendering (/content returns rendered HTML)
const cfBrowser = createCfBrowserFetcher({
  accountId: env.CF_ACCOUNT_ID,
  apiToken: env.CF_API_TOKEN,
});

// Option B: Zyte Extract API (supports rendered HTML + XHR/fetch JSON network capture)
const zyteBrowser = createZyteFetcher({
  apiKey: env.ZYTE_API_KEY,
  defaultMode: "browser",
});

const probe = await probePageData("https://example.org/products/widget", {
  staticFetcher,
  browserFetcher: zyteBrowser, // or cfBrowser when XHR JSON capture isn't needed
});

console.log({
  strategy: probe.strategy,
  requiresBrowser: probe.requiresBrowser,
  staticStatus: probe.staticStatus,
  tierUsed: probe.tierUsed,
  discoveredJsonApiUrls: probe.discoveredJsonApiUrls,
});
```

> **Note:** `crawl-kit` detects block/challenge responses so your crawler can back off or escalate to a browser tier. It does not solve CAPTCHAs or bypass anti-bot protections on its own.

---

### 2. Probing for feeds and sitemaps

Site discovery normally starts with `probeHomepage`. It fetches the landing page and `robots.txt` (unless `fetchRobots: false`), fingerprints the platform (`shopify`, `woocommerce`, `bigcommerce`, `magento`, `shopware`, `wix`, `wordpress`, `substack`, `ghost`, `nextjs`, etc.), collects `<link rel="alternate">` feeds, and extracts `Sitemap:` URLs and wildcard `Crawl-delay:` values from `robots.txt`.

From there, `probeFeeds` tests seed URLs, discovered feeds, and common feed paths (`/feed`, `/rss.xml`, `/atom.xml`, etc.), and `probeSitemaps` checks `robots.txt` sitemaps and common paths including `.xml.gz` (up to 4 MiB):

```ts
import {
  createHttpFetcher,
  parseFeed,
  parseSitemapXml,
  probeFeeds,
  probeHomepage,
  probeSitemaps,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createHttpFetcher();

// 1. Baseline homepage + robots.txt probe (note: fetcher is the 2nd argument)
const home = await probeHomepage("https://blog.example.org", fetcher);
console.log({
  platform: home.platform,
  robotsCrawlDelayMs: home.robotsCrawlDelayMs,
  discoveredFeeds: home.discoveredFeeds,
});

// 2. Discover and validate RSS, Atom, or JSON Feeds
const feedProbe = await probeFeeds({
  finalUrl: home.finalUrl,
  discoveredFeeds: home.discoveredFeeds,
  fetcher,
});

if (feedProbe.feedUrl) {
  console.log({
    feedUrl: feedProbe.feedUrl,
    feedType: feedProbe.feedType,
    isFullContent: feedProbe.isFullContent,
    itemCount: feedProbe.itemCount,
  });

  // Fetch and parse normalized items when you're ready to ingest
  const feedRes = await fetcher.fetch({ url: feedProbe.feedUrl });
  const parsed = parseFeed(feedRes.body, feedRes.finalUrl);
  for (const item of parsed.items.slice(0, 5)) {
    console.log(item.title, item.canonicalUrl, item.publishedAt);
  }
}

// 3. Discover sitemaps (supports <sitemapindex>, <urlset>, and .xml.gz)
const sitemapProbe = await probeSitemaps({
  baseUrl: home.finalUrl,
  robotsSitemaps: home.robotsSitemaps,
  fetcher,
});

if (sitemapProbe.kind === "index") {
  // Walk child sitemaps yourself with parseSitemapXml
  for (const child of sitemapProbe.childSitemaps.slice(0, 3)) {
    const childRes = await fetcher.fetch({ url: child.url, decompressGzip: true });
    const childMap = parseSitemapXml(childRes.body, childRes.finalUrl);
    if (childMap.kind === "urlset") {
      console.log(child.url, "entries:", childMap.urls.length);
    }
  }
} else if (sitemapProbe.kind === "urlset") {
  console.log("Total URLs in sitemap:", sitemapProbe.totalEntries);
  console.log("Sample:", sitemapProbe.sampleUrls.slice(0, 5));
}
```

- `isFullContent` is a heuristic check over the first 5 feed items: if average length is at least 180 words and fewer than half end with `"read more"` / `"continue reading"` / `"subscribe to read"` markers, you can ingest straight from the feed instead of fetching every article URL.
- `probeSitemaps` returns a discovery sample (up to 25 `sampleUrls` on a `urlset`, plus `totalEntries` and `childSitemaps` on an index). Your application owns walking child sitemaps recursively.

---

### 3. Probing for store feeds (Shopify & WooCommerce)

Many independent stores expose public JSON product endpoints that are faster, cleaner, and less fragile than scraping HTML. `probeStoreApis` checks Shopify (`/products.json`) and WooCommerce Store API (`/wp-json/wc/store/v1/products`) and returns sample product URLs and parsed Shopify summaries.

```ts
import {
  createHttpFetcher,
  parseShopifyProductsJson,
  parseWooCommerceProductsJson,
  probeHomepage,
  probeStoreApis,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createHttpFetcher();
const home = await probeHomepage("https://shop.example.org", fetcher);

const store = await probeStoreApis({
  baseUrl: home.finalUrl,
  platform: home.platform,
  fetcher,
});

if (store.apiType === "shopify_json" && store.endpointUrl) {
  console.log("Shopify sample products:", store.sampleProducts?.length);

  // When crawling the full catalog, paginate /products.json and normalize each page
  const pageRes = await fetcher.fetch({
    url: `${store.endpointUrl}?limit=250&page=1`,
    headers: { Accept: "application/json" },
    maxBytes: 4 * 1024 * 1024,
  });
  const products = parseShopifyProductsJson(pageRes.body, home.finalUrl);
  for (const product of products) {
    console.log({
      title: product.title,
      url: product.url,
      vendor: product.vendor,
      variants: product.variants.map((v) => ({
        sku: v.sku,
        price: v.price,
        available: v.available,
      })),
    });
  }
} else if (store.apiType === "woocommerce_store_api" && store.endpointUrl) {
  console.log("WooCommerce Store API:", store.endpointUrl);
  console.log("Sample products:", store.sampleWooCommerceProducts?.length ?? 0);

  // Paginate /wp-json/wc/store/v1/products and normalize minor-unit prices + stock flags
  const wooRes = await fetcher.fetch({
    url: `${store.endpointUrl}?per_page=100&page=1`,
    headers: { Accept: "application/json" },
    maxBytes: 4 * 1024 * 1024,
  });
  const wooProducts = parseWooCommerceProductsJson(wooRes.body, home.finalUrl);
  console.log(wooProducts.map((p) => ({ name: p.name, price: p.price, inStock: p.isInStock })));
}
```

If `platform` is `"unknown"`, `probeStoreApis` tests both Shopify and WooCommerce endpoints and returns `apiType: null` if neither responds with valid product data.

---

### 4. Fetching a page's content

Use `createHttpFetcher()` (or `fetchTextCapped` directly) to fetch HTML, XML, or JSON safely. Every request validates the target URL and every redirect hop against SSRF rules (blocking private/loopback/link-local/CGNAT IPs, metadata hosts, and embedded credentials), strips `Authorization` and `Cookie` headers on cross-origin redirects, enforces `timeoutMs` and streaming `maxBytes` limits, and supports conditional requests (`If-None-Match` / `If-Modified-Since`).

To turn raw HTML into clean article metadata and Markdown, pass the body to `extractDocumentFromHtml` (backed by `@mozilla/readability`):

```ts
import {
  chunkMarkdownForEmbedding,
  createHttpFetcher,
  extractDocumentFromHtml,
  extractLinksFromIndex,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createHttpFetcher({
  userAgent: "my-crawler/1.0",
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 15_000,
});

const res = await fetcher.fetch({
  url: "https://example.org/posts/building-fast-crawlers",
  headers: { "If-None-Match": '"previous-etag"' },
});

if (res.notModified) {
  console.log("Unchanged (304 Not Modified)");
} else if (res.status < 400) {
  const doc = extractDocumentFromHtml(res.body, res.finalUrl);
  console.log({
    title: doc.title,
    author: doc.author,
    excerpt: doc.excerpt,
    wordCount: doc.wordCount,
    markdown: doc.markdown,
  });

  // Optional: chunk Markdown into ~600-token overlapping windows for embeddings
  const chunks = chunkMarkdownForEmbedding(doc.markdown, 600, 100);
  console.log(`Prepared ${chunks.length} embedding chunks`);
}

// Need to discover article links from an index or archive page?
const indexRes = await fetcher.fetch({ url: "https://example.org/blog" });
const candidatePostUrls = extractLinksFromIndex(indexRes.body, indexRes.finalUrl);
console.log(candidatePostUrls);
```

For lower-level text extraction or LLM workflows, `@mattdennewitz/crawl-kit/core` also exports `htmlToMarkdown`, `stripHtmlToText` (linear-time O(N) tag stripping), `extractCleanDomText` (block/table-aware DOM text fallback for legacy table-based pages where Readability drops content), and `splitMarkdownForExtraction` (splits long Markdown documents along heading/paragraph boundaries).

---

### 5. Fetching a product from a URL

Product pages vary wildly: some embed clean Schema.org JSON-LD or Microdata in static HTML, while others load prices and variants via client-side XHR calls.

#### Static HTML extraction (Schema.org JSON-LD, Microdata, RDFa, and meta tags)

Start by stripping e-commerce tracking query parameters with `canonicalizeUrl`, fetching the page statically, and pulling structured data with `extractStructuredData` and `findStructuredItemsByTypes`:

```ts
import {
  ECOMMERCE_TRACKING_PARAMS,
  canonicalizeUrl,
  createHttpFetcher,
  extractMetaTags,
  extractStructuredData,
  findStructuredItemsByTypes,
} from "@mattdennewitz/crawl-kit/core";

const productUrl = canonicalizeUrl(
  "https://shop.example.org/products/analog-synth?utm_source=newsletter&_pos=1",
  { trackingParams: ECOMMERCE_TRACKING_PARAMS }
);

const fetcher = createHttpFetcher();
const res = await fetcher.fetch({ url: productUrl });

if (res.status < 400 && res.body) {
  const structured = extractStructuredData(res.body);
  const matches = findStructuredItemsByTypes(structured, [
    "Product",
    "ProductGroup",
    "MusicAlbum",
  ]);

  if (matches.length > 0) {
    // Each match gives { source: "jsonld" | "microdata" | "rdfa", type, item }
    console.log("Structured product data:", matches);
  } else {
    // Fall back to OpenGraph / Twitter / standard <meta> tags
    const meta = extractMetaTags(res.body, res.finalUrl);
    console.log("Fallback meta:", {
      title: meta.title,
      description: meta.description,
      og: meta.og,
    });
  }
}
```

#### JS-rendered pages and managed product extraction (Zyte)

When a product page hides data behind bot protection or renders prices dynamically via XHR/fetch, you can use `createZyteFetcher` with `extractProduct: true` (Zyte's structured product schema) and/or `captureJsonResponses: true` to inspect internal API payloads:

```ts
import { createZyteFetcher } from "@mattdennewitz/crawl-kit/core";

const zyte = createZyteFetcher({
  apiKey: env.ZYTE_API_KEY,
  defaultMode: "browser",
});

const res = await zyte.fetch({
  url: "https://store.example.org/product/123",
  extractProduct: true,
  captureJsonResponses: true,
  networkCaptureFilters: [
    { filterType: "url", value: "/api/", matchType: "contains", httpResponseBody: true },
  ],
});

if (res.extractedProduct) {
  console.log({
    name: res.extractedProduct.name,
    price: res.extractedProduct.price,
    currency: res.extractedProduct.currency,
    availability: res.extractedProduct.availability,
    sku: res.extractedProduct.sku,
    brand: res.extractedProduct.brand?.name,
    variants: res.extractedProduct.variants?.length ?? 0,
  });
}

for (const captured of res.capturedJsonResponses ?? []) {
  console.log("Captured XHR JSON:", captured.url, captured.status);
}
```

---

### 6. Tiered fetching with escalation and daily budget guards

`createEscalatingFetcher` chains fetchers in order (for example: static HTTP -> Cloudflare Browser Rendering -> Zyte). It only moves to the next tier when `shouldEscalate` returns `true` (default: `isChallengeOrBlockedResponse`) or a recoverable transport error occurs, and `canEscalate` lets you gate paid tiers against a daily D1 budget.

Validation failures, SSRF blocks, and explicit `maxBytes` cap errors never escalate to paid tiers.

```ts
import { consumeDailyBudget, createCfBrowserFetcher } from "@mattdennewitz/crawl-kit/cf";
import {
  createEscalatingFetcher,
  createHttpFetcher,
  createZyteFetcher,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createEscalatingFetcher(
  [
    createHttpFetcher(),
    createCfBrowserFetcher({
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_API_TOKEN,
    }),
    createZyteFetcher({
      apiKey: env.ZYTE_API_KEY,
      defaultMode: "browser",
    }),
  ],
  {
    canEscalate: async (tierIndex) => {
      // Tier 0 is free static HTTP; gate tier 1 (cf_browser) and tier 2 (zyte)
      if (tierIndex === 1) return consumeDailyBudget(env.DB, "cf_browser", 500);
      if (tierIndex === 2) return consumeDailyBudget(env.DB, "zyte", 250);
      return true;
    },
    onEscalate: ({ fromTier, toTierIndex, url, reason }) => {
      console.log(`Escalating ${url} from ${fromTier ?? "error"} to tier ${toTierIndex} (${reason})`);
    },
  }
);

const res = await fetcher.fetch({ url: "https://shop.example.org/products/synth-1" });
console.log(`Fetched via ${res.tierUsed} (HTTP ${res.status})`);
```

---

### 7. Fetching Substack archives and posts

For Substack publications, `@mattdennewitz/crawl-kit/core` provides direct JSON API helpers with SSRF validation, slug path-traversal checks, and paywall stub detection:

```ts
import {
  extractDocumentFromHtml,
  fetchSubstackArchivePage,
  fetchSubstackPostByUrl,
} from "@mattdennewitz/crawl-kit/core";

const archivePosts = await fetchSubstackArchivePage("https://example.substack.com", 0, 12);

for (const entry of archivePosts) {
  const post = await fetchSubstackPostByUrl(entry.canonical_url);
  if (!post || post.isPaywalledStub) continue;

  const doc = extractDocumentFromHtml(post.bodyHtml, post.canonicalUrl, {
    isFragment: true,
    fallbackTitle: post.title,
  });

  console.log({
    title: doc.title,
    author: post.author,
    publishedAt: post.postDate,
    wordCount: doc.wordCount,
  });
}
```

---

### 8. Cloudflare Workers crawl operations (`@mattdennewitz/crawl-kit/cf`)

`@mattdennewitz/crawl-kit/cf` provides stateless helpers backed by Cloudflare D1, R2, and Queues using structural types (`D1LikeDatabase`, `R2LikeBucket`, `QueueLike`), so they work directly with Workers bindings or lightweight test mocks.

Run `CRAWL_OPS_SCHEMA_SQL` once in a D1 migration to create `sources`, `source_url_seen`, `domain_crawl_state`, and `daily_budgets`.

```ts
import {
  CRAWL_OPS_SCHEMA_SQL,
  consumeDailyBudget,
  filterUnseenOrChangedUrls,
  getGzippedText,
  hashUrl,
  putGzippedText,
  refundDailyBudget,
  sendQueueBatch,
  upsertSeenUrlsBatch,
  waitForDomainPoliteness,
} from "@mattdennewitz/crawl-kit/cf";
import { createHttpFetcher } from "@mattdennewitz/crawl-kit/core";

// Reference SQL for D1 migrations:
console.log(CRAWL_OPS_SCHEMA_SQL);

const targetUrl = "https://store.example.org/products/1";
const candidates = [
  {
    urlHash: await hashUrl(targetUrl),
    versionTag: "2026-12-17T00:00:00Z", // e.g. sitemap <lastmod> or product updated_at
    url: targetUrl,
  },
];

// 1. Keep only unseen URLs, changed versionTags, or URLs past recheckAfterMs
const due = await filterUnseenOrChangedUrls(env.DB, "store-slug", candidates, {
  recheckAfterMs: 24 * 60 * 60 * 1000,
});

const fetcher = createHttpFetcher();

for (const item of due) {
  // 2. Respect per-domain politeness across concurrent Workers
  await waitForDomainPoliteness(env.DB, item.url, { defaultMinDelayMs: 1500 });

  // 3. Account for metered API budgets (and refund on transient errors)
  const hasBudget = await consumeDailyBudget(env.DB, "zyte", 250);
  if (!hasBudget) break;

  try {
    const res = await fetcher.fetch({ url: item.url });

    // 4. Store compressed snapshots in R2 (automatically decompressed by magic bytes)
    await putGzippedText(env.BUCKET, `snapshots/${item.urlHash}.html`, res.body, "text/html");
    const cachedHtml = await getGzippedText(env.BUCKET, `snapshots/${item.urlHash}.html`);
    console.log("Stored snapshot bytes:", cachedHtml?.length ?? 0);
  } catch (err) {
    await refundDailyBudget(env.DB, "zyte");
    throw err;
  }
}

// 5. Mark processed URLs seen with their latest versionTag and enqueue downstream work
await upsertSeenUrlsBatch(env.DB, "store-slug", due);
await sendQueueBatch(env.CRAWL_QUEUE, due.map((d) => ({ url: d.url, urlHash: d.urlHash })));
```

---

### 9. Crawl policy and web search helpers

`@mattdennewitz/crawl-kit/core` also includes domain-neutral scheduling, site identity normalization, and Context.dev web search:

```ts
import {
  computeAdaptivePollInterval,
  computeFailureBackoff,
  extractSiteIdentity,
  searchContextDev,
} from "@mattdennewitz/crawl-kit/core";

// Normalize a URL into a stable siteKey (isolating multi-tenant subdomains/paths)
const identity = extractSiteIdentity("https://www.example.substack.com/p/hello-world");
console.log(identity);
// -> { siteKey: "example.substack.com", hostname: "example.substack.com", substackSlug: "example", isMultiTenant: true, ... }

// Tighten poll intervals when new items arrive, relax when idle
const nextPollMins = computeAdaptivePollInterval(180, 3, { minMins: 60, maxMins: 720 });

// Exponential backoff with circuit-breaker mode after repeated failures
const backoff = computeFailureBackoff(2, "active", { pauseAfterFailures: 10 });
console.log({ nextPollMins, backoff });

// Search the web via api.context.dev/v1/web/search
const search = await searchContextDev(env.CONTEXT_DEV_API_KEY, "modular synth store shopify", {
  numResults: 5,
});
console.log(search.results);
```

---

## Summary of Capabilities

### `@mattdennewitz/crawl-kit/core`
- **SSRF-safe HTTP fetching & conditional GETs (`fetchTextCapped`, `assertSafeUrl`, `readStreamCapped`, `decodeResponseBytes`, `parseCharsetFromContentType`, `extractCapturedResponseHeaders`, `sanitizeHttpValidatorHeader`, `sanitizeEtagHeader`, `sanitizeLastModifiedHeader`, `isValidatorWithinMaxAge`, `buildConditionalRequestHeaders`, `stripConditionalRequestHeaders`, `isSameConditionalResourceUrl`)**: Enforces `http:`/`https:`, rejects private/loopback/CGNAT/link-local/metadata IPs and embedded credentials, checks every manual redirect hop, strips `Authorization`/`Cookie` on cross-origin redirects, caps response bytes while streaming, decompresses `.gz` payloads safely, decodes non-UTF-8 charsets via BOM/`Content-Type`/meta sniffing, captures an allowlist of WAF/rate-limit headers, and validates ETag/Last-Modified conditional requests.
- **Tiered fetchers, WAF classifier & budget guards (`createHttpFetcher`, `createZyteFetcher`, `createContextDevFetcher`, `hydrateHtmlWithContextMetadata`, `createEscalatingFetcher`, `createMemoryEscalationHintStore`, `wrapWithDailyBudget`, `DailyBudgetExhaustedError`, `classifyBlockResponse`, `isChallengeOrBlockedResponse`, `isStorefrontLockoutResponse`, `isSoftNotFoundResponse`, `parseRetryAfterMs`)**: Uniform `Fetcher` interface across static HTTP, Context.dev `/v1/web/scrape`, Zyte Extract API (gzip/deflate), and Cloudflare Browser Rendering with sticky per-domain escalation hints, isolate-level batched daily credit reservation with in-flight coalescing and error refunds, structured WAF/challenge/CAPTCHA/PoW/lockout/waiting-room classification, `Retry-After` parsing, and soft-404 detection.
- **Discovery probes (`probeHomepage`, `probeFeeds`, `probeSitemaps`, `probeStoreApis`, `probePageData`, `detectPlatformFromHtml`, `COMMON_SITEMAP_PATHS`)**: Platform fingerprinting (Shopify, WooCommerce, BigCommerce, Magento, Shopware, Wix, Squarespace, Big Cartel, Bandcamp, Substack, Ghost, WordPress, Beehiiv, Buttondown, Next.js, Nuxt), `robots.txt` parsing, RSS/Atom/JSON Feed detection, XML/gzip sitemap inspection, Shopify/WooCommerce JSON probing, and static-vs-browser strategy selection.
- **Parsers, URL & extraction utilities (`extractStructuredData`, `findStructuredItemsByTypes`, `extractJsonLdNodes`, `extractMicrodataItems`, `extractMetaTags`, `extractHreflangAlternates`, `pickPreferredLocaleUrl`, `parseFeed`, `parseSitemapXml`, `parseRobotsTxt`, `parseShopifyProductsJson`, `parseWooCommerceProductsJson`, `extractDocumentFromHtml`, `extractCleanDomText`, `htmlToMarkdown`, `stripHtmlToText`, `extractLinksFromIndex`, `canonicalizeUrl`, `resolveAbsoluteHttpUrl`, `isSameRegistrableDomain`, `isNonHtmlAssetUrl`, `isNonProductChildSitemapUrl`, `chunkMarkdownForEmbedding`, `splitMarkdownForExtraction`, `fetchSubstackArchivePage`, `fetchSubstackPost`, `fetchSubstackPostByUrl`)**.
- **Policy & search (`extractSiteIdentity`, `detectSubstackSlug`, `computeAdaptivePollInterval`, `computeFailureBackoff`, `searchContextDev`)**.

### `@mattdennewitz/crawl-kit/cf`
- **D1 crawl operations**: `CRAWL_OPS_SCHEMA_SQL`, `waitForDomainPoliteness`, `recordDomainBackoff`, `hashUrl`, `filterSeenUrlHashes`, `filterUnseenOrChangedUrls`, `markUrlSeen`, `markUrlsSeenBatch`, `isUrlSeen`, `upsertSeenUrlsBatch`, `pruneOldSeenUrls`, `consumeDailyBudget`, `consumeDailyBudgetBatch`, `refundDailyBudget`, `refundDailyBudgetBatch`, `getDailyBudgetUsage`, `createD1DailyBudgetStore`.
- **R2, Queues, and Browser Rendering**: `gzipString`, `gunzipToString`, `putGzippedText`, `getGzippedText`, `sendQueueBatch`, `createCfBrowserFetcher`.

---

## Out of Scope by Design

1. **Not a workflow scheduler or full-catalog pagination engine**:
   `crawl-kit` provides stateless probes and D1/Queue primitives, not a cron runner or distributed queue topology. `probeSitemaps` returns a discovery sample, and `probeStoreApis` samples up to 5 products — your application owns child sitemap recursion, Shopify/WooCommerce pagination fan-out, retries, and workflow orchestration.
2. **Not a domain-specific schema normalizer**:
   `extractStructuredData`, `parseShopifyProductsJson`, and `parseWooCommerceProductsJson` return raw Schema.org nodes and normalized Shopify/WooCommerce summaries. Mapping brands, prices, currencies, condition, stock status, or categories into your own database schema belongs in your application.
3. **Does not evaluate `robots.txt` `Allow:` / `Disallow:` path rules**:
   `parseRobotsTxt` extracts `Sitemap:` URLs and wildcard (`*`) `Crawl-delay:` values only. It does not check `Allow`/`Disallow` path matching before fetching URLs; add a path matcher in your crawler if required.
4. **Cloudflare Browser Rendering and Context.dev adapters do not intercept XHR/fetch JSON**:
   `createCfBrowserFetcher` calls the Cloudflare Browser Rendering REST `/content` endpoint and `createContextDevFetcher` calls `POST /v1/web/scrape`, both of which return rendered output only (`capturedJsonResponses` is not populated; `networkCapture: false`). When probing JS-heavy sites that hydrate via internal JSON APIs, use `createZyteFetcher` with `captureJsonResponses: true` or wrap a Worker Puppeteer/Playwright binding in a `Fetcher`.
5. **Not a DNS-rebinding shield or network-layer egress firewall**:
   `assertSafeUrl` validates schemes, literal IPs, hostnames, and HTTP redirect targets in JavaScript. Because Workers `fetch()` does not expose resolved DNS IPs before connecting, `crawl-kit` cannot block DNS rebinding from attacker-controlled hostnames that resolve to internal addresses.
6. **No CAPTCHA solving, anti-bot evasion, or session management**:
   `isChallengeOrBlockedResponse` flags common blocks and challenge pages so callers can back off or escalate to a browser/Zyte tier, but `crawl-kit` never solves CAPTCHAs, rotates proxies itself, or manages authenticated cookie jars across requests.

---

## Development & Releases

```bash
pnpm install
pnpm check       # biome lint + tsc --noEmit + vitest run + tsc build
```

Cutting a new release:

1. Bump `"version"` in `package.json` (e.g. `0.2.0`) and commit on `main`.
2. Tag and push `v0.2.0`:
   ```bash
   git tag v0.2.0
   git push origin main v0.2.0
   ```
3. GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)) validates the version tag, runs `pnpm check`, packs `crawl-kit-0.2.0.tgz`, and attaches it to the `v0.2.0` GitHub Release.
