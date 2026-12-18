# `@mattdennewitz/crawl-kit`

Worker-safe web crawling, probing, structured data extraction, and Cloudflare Workers operational primitives.

Built to run identically in Cloudflare Workers (`workerd`), Node.js (>= 22), and Vite/ESM bundlers with zero Node built-in runtime dependencies (`node:*`, `Buffer`, `process`, or `require`).

---

## Install (GitHub Releases — no npm required)

Install pre-built `.tgz` assets attached to GitHub Releases directly via `pnpm`, `npm`, or `yarn`:

```bash
pnpm add https://github.com/mattdennewitz/crawl-kit/releases/download/v0.1.0/crawl-kit-0.1.0.tgz
```

To upgrade to a newer release, bump the release tag/version URL in `package.json` and run `pnpm install`.

Because release assets contain pre-compiled ESM (`.js`) and declarations (`.d.ts`) under `dist/`, installs work out of the box in local dev, CI, and Cloudflare Workers builds without publishing to npm or needing a workspace TypeScript build step.

---

## Package Entrypoints

`@mattdennewitz/crawl-kit` splits cleanly into two entrypoints:

- **`@mattdennewitz/crawl-kit/core`** (default entrypoint `.`): Runtime-agnostic HTTP/SSRF guards, tiered fetchers, site/feed/sitemap/store/page-data probes, HTML/XML/feed/structured-data parsers, policy utilities, and Context.dev search.
- **`@mattdennewitz/crawl-kit/cf`**: Cloudflare Workers operational helpers using structural D1, R2, and Queue interfaces (`D1LikeDatabase`, `R2LikeBucket`, `QueueLike`), a reference D1 SQLite schema (`CRAWL_OPS_SCHEMA_SQL`), atomic domain politeness, mutable URL recrawl tracking, daily budget accounting, gzipped R2 helpers, and a Cloudflare Browser Rendering REST `/content` fetcher.

Under the hood, DOM parsing uses `#linkedom` conditional exports in `package.json#imports` so Cloudflare Workers resolve `linkedom/worker` automatically while Node/CJS callers resolve `linkedom`.

---

## Quick Start

### 1. Discover & extract structured product/page data

```ts
import {
  createHttpFetcher,
  extractStructuredData,
  fetchTextCapped,
  findStructuredItemsByTypes,
  probeHomepage,
  probePageData,
  probeSitemaps,
  probeStoreApis,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createHttpFetcher({ fetchText: fetchTextCapped });

// 1. Inspect homepage, platform hints, robots.txt sitemaps, and crawl-delay
const home = await probeHomepage("https://shop.example.org", { fetcher });

// 2. Probe store JSON APIs (Shopify /products.json or WooCommerce Store API) or sitemaps
const store =
  home.platform === "shopify" || home.platform === "woocommerce"
    ? await probeStoreApis({
        baseUrl: home.finalUrl,
        platform: home.platform,
        fetcher,
      })
    : null;

const sitemaps = await probeSitemaps({
  baseUrl: home.finalUrl,
  robotsSitemaps: home.robotsSitemaps,
  fetcher,
});

// 3. Probe a sample product/article page and inspect JSON-LD / Microdata / RDFa / meta
const pageProbe = await probePageData("https://shop.example.org/products/synth-1", {
  staticFetcher: fetcher,
});

if (pageProbe.structuredData) {
  const products = findStructuredItemsByTypes(pageProbe.structuredData, [
    "Product",
    "ProductGroup",
    "MusicAlbum",
  ]);
  console.log(products);
}

// Or extract directly from raw HTML
const extracted = extractStructuredData("<html>...</html>");
```

### 2. Tiered fetching (Static HTTP -> CF Browser Rendering -> Zyte)

```ts
import { createCfBrowserFetcher } from "@mattdennewitz/crawl-kit/cf";
import {
  createEscalatingFetcher,
  createHttpFetcher,
  createZyteFetcher,
  fetchTextCapped,
} from "@mattdennewitz/crawl-kit/core";

const fetcher = createEscalatingFetcher([
  createHttpFetcher({ fetchText: fetchTextCapped }),
  createCfBrowserFetcher({
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
  }),
  createZyteFetcher({
    apiKey: env.ZYTE_API_KEY,
    defaultMode: "browser",
  }),
]);

const res = await fetcher.fetch({
  url: "https://store.example.org/product/123",
  captureJsonResponses: true,
  networkCaptureFilters: [
    { filterType: "url", value: "/api/", matchType: "contains", httpResponseBody: true },
  ],
});
```

### 3. Cloudflare Workers D1 politeness, mutable recrawl tracking, and budgets

```ts
import {
  CRAWL_OPS_SCHEMA_SQL,
  consumeDailyBudget,
  filterUnseenOrChangedUrls,
  hashUrl,
  upsertSeenUrlsBatch,
  waitForDomainPoliteness,
} from "@mattdennewitz/crawl-kit/cf";

// Bootstrap tables once via migrations (reference schema exported as CRAWL_OPS_SCHEMA_SQL)
const allowed = await consumeDailyBudget(env.DB, "zyte", 250);
if (!allowed) throw new Error("Daily Zyte budget exhausted");

await waitForDomainPoliteness(env.DB, "https://store.example.org/products/1", {
  defaultMinDelayMs: 1500,
});

const candidates = [
  {
    urlHash: await hashUrl("https://store.example.org/products/1"),
    versionTag: "2026-12-17T00:00:00Z",
    url: "https://store.example.org/products/1",
  },
];

// Skips previously seen URLs unless versionTag changed or recheckAfterMs elapsed
const due = await filterUnseenOrChangedUrls(env.DB, "store-slug", candidates, {
  recheckAfterMs: 24 * 60 * 60 * 1000,
});

// After processing:
await upsertSeenUrlsBatch(env.DB, "store-slug", due);
```

---

## What `crawl-kit` IS Capable Of

### Fetch, Transport & SSRF Guard (`@mattdennewitz/crawl-kit/core`)
- **SSRF-validated capped HTTP client (`fetchTextCapped`, `assertSafeUrl`, `isPrivateOrLocalHostname`, `readStreamCapped`)**:
  - Enforces `http:` / `https:` schemes and rejects `localhost`, `.local`, loopback, RFC1918, CGNAT, link-local IPv4/IPv6, IPv4-mapped/compatible IPv6, and Teredo addresses.
  - Validates every redirect hop (`redirect: "manual"` with loop detection and configurable `maxRedirects`) and strips `Authorization` and `Cookie` headers on cross-origin redirects while preserving `If-None-Match` and `If-Modified-Since`.
  - Streams response bodies with byte caps (`maxBytes`), timeouts (`timeoutMs`), and `.gz` / `.xml.gz` decompression (`gunzipBytes`, `gunzipResponseText`) guarded against decompression bombs.
- **Pluggable tiered fetchers**:
  - `createHttpFetcher`: static fetch wrapper.
  - `createZyteFetcher`: Zyte REST API adapter supporting HTTP responses (`httpResponseBody` + gzip decompression), `browserHtml`, and `networkCapture` XHR/fetch JSON interception.
  - `createEscalatingFetcher`: tiered fallback (`http` -> `cf_browser` -> `zyte`) reacting to block/challenge statuses (`isChallengeOrBlockedResponse`) or caller predicates (`canEscalate`), while never escalating explicit `maxBytes` cap failures to paid tiers.

### Discovery Probes (`@mattdennewitz/crawl-kit/core`)
- **`probeHomepage`**: Fetches a target homepage and returns extracted meta tags (`extractMetaTags`), platform hint (`detectPlatformFromHtml`: `shopify`, `woocommerce`, `bigcartel`, `squarespace`, `bandcamp`, `substack`, `ghost`, `wordpress`, `beehiiv`, `buttondown`, `nextjs`, `nuxt`, `unknown`), `<link rel="alternate">` feeds, `robots.txt` sitemap URLs & `Crawl-delay`, embedded state hints (`__NEXT_DATA__`, `__NUXT__`, `__NUXT_DATA__`, Remix/Apollo/Shopify/WooCommerce markers), and `isLikelySpaShell`.
- **`probeFeeds`**: Tests seed/discovered/common RSS, Atom, and JSON Feed endpoints and reports full-content vs summary heuristics (`isFullContentFeed`).
- **`probeSitemaps`**: Checks seed/robots/common sitemap paths (`sitemap.xml`, `sitemap_index.xml`, `sitemap_products_1.xml`, etc.), parses `<sitemapindex>` and `<urlset>`, and supports `.xml.gz` up to 4 MiB.
- **`probeStoreApis`**: Probes Shopify (`/products.json?limit=...`) and WooCommerce Store API (`/wp-json/wc/store/v1/products?per_page=...`) endpoints and returns validated sample product URLs and Shopify product summaries.
- **`probePageData`**: Inspects a sample detail page statically (`static_jsonld`, `static_microdata`, `static_embedded_json`, `static_html`) and optionally escalates to a browser fetcher (`browser_xhr_json`, `browser_dom`) if an SPA shell or block is detected.

### Parsers & Content Extraction (`@mattdennewitz/crawl-kit/core`)
- **Structured data (`extractStructuredData`, `findStructuredItemsByTypes`)**:
  - Combines `@marbec/web-auto-extractor` (Microdata + RDFa + JSON-LD) with a linear-time `<script type="application/ld+json">` scanner (`extractJsonLdNodes`, `flattenJsonLdNodes`, `findJsonLdByTypes`) and a resilient `linkedom` Microdata fallback (`extractMicrodataItems`, handling cyclic/diamond `itemref` graphs with depth/scope budgets and prototype-pollution guards).
- **Sitemaps & `robots.txt` (`parseSitemapXml`, `parseRobotsTxt`)**:
  - Single-pass linear XML scanner (handles namespaced tags, unclosed child tags, DOCTYPE internal subsets, and single-pass HTML5/XML entities) plus `robots.txt` `Sitemap:` and wildcard `Crawl-delay:` extraction.
- **Store & Substack helpers (`parseShopifyProductsJson`, `fetchSubstackArchivePage`, `fetchSubstackPost`, `fetchSubstackPostByUrl`)**:
  - Normalizes Shopify `/products.json` variants, options, images, and tags, and queries public Substack JSON APIs with SSRF checks and slug path-traversal rejection.
- **Feeds, HTML & Text (`parseFeed`, `discoverFeedsFromHtml`, `extractDocumentFromHtml`, `htmlToMarkdown`, `stripHtmlToText`, `extractLinksFromIndex`, `canonicalizeUrl`, `chunkMarkdownForEmbedding`, `splitMarkdownForExtraction`)**:
  - RSS 2.0 / Atom / JSON Feed 1.x parsing via `fast-xml-parser`.
  - `@mozilla/readability` article extraction and DOM-to-Markdown conversion.

### Policy, Search & Cloudflare Ops (`@mattdennewitz/crawl-kit/core` & `/cf`)
- **Policy & Search**: `computeAdaptivePollInterval`, `computeFailureBackoff`, `extractSiteIdentity`, `detectSubstackSlug`, and `searchContextDev`.
- **Cloudflare Workers adapters (`@mattdennewitz/crawl-kit/cf`)**:
  - `CRAWL_OPS_SCHEMA_SQL` reference D1 schema (`sources`, `source_url_seen`, `domain_crawl_state`, `daily_budgets`).
  - `waitForDomainPoliteness`: atomic compare-and-swap slot reservation in D1 with monotonic `last_fetched_at`.
  - `hashUrl`, `filterSeenUrlHashes`, `filterUnseenOrChangedUrls`, `markUrlsSeenBatch`, `upsertSeenUrlsBatch`, `pruneOldSeenUrls`: insert-once or `version_tag` / `recheckAfterMs` recrawl tracking.
  - `consumeDailyBudget`, `consumeDailyBudgetBatch`, `refundDailyBudget`, `refundDailyBudgetBatch`, `getDailyBudgetUsage`.
  - `sendQueueBatch`, `gzipString`, `gunzipToString`, `putGzippedText`, `getGzippedText`.
  - `createCfBrowserFetcher`: Cloudflare Browser Rendering REST `/content` fetcher with SSRF guards, header/error validation, and capped JSON stream reading.

---

## What `crawl-kit` IS NOT Capable Of (Out of Scope by Design)

1. **Not a workflow scheduler or full-catalog pagination engine**:
   `crawl-kit` provides stateless probes and D1/Queue primitives, not a cron runner or distributed queue topology. `probeSitemaps` inspects the discovery sitemap sample, and `probeStoreApis` samples a few products — your application owns child sitemap recursion, Shopify `?limit=250&page=N` / WooCommerce pagination fan-out, retries, and workflow steps.
2. **Not a domain-specific schema normalizer**:
   `extractStructuredData` and `parseShopifyProductsJson` return raw Schema.org nodes and normalized Shopify summaries. Your application decides how to map brands, models, prices, currencies, condition (`new`/`used`/`mint`), stock availability, categories, or editorial articles into your database.
3. **Does not enforce `robots.txt` `Allow:` / `Disallow:` path rules**:
   `parseRobotsTxt` extracts `Sitemap:` URLs and wildcard (`*`) `Crawl-delay:` values only. It does **not** evaluate user-agent-specific `Allow`/`Disallow` path matching before fetching URLs; add a path matcher in your crawler if required.
4. **Cloudflare Browser Rendering adapter cannot intercept XHR/fetch JSON**:
   `createCfBrowserFetcher` uses the Cloudflare Browser Rendering REST `/content` endpoint, which returns rendered HTML only (`capturedJsonResponses` is not populated). When probing JS-heavy sites that hydrate via internal JSON APIs, use `createZyteFetcher` with `networkCapture` or wire a Worker Puppeteer/Playwright binding into `Fetcher`.
5. **Not a DNS-rebinding shield or network-layer egress firewall**:
   `assertSafeUrl` validates URL schemes, ports, literal IP ranges, and HTTP redirect destinations at the `fetch()` layer in JS. Because Workers `fetch()` does not expose raw DNS resolution prior to TCP connection, `crawl-kit` cannot prevent DNS rebinding against attacker-controlled hostnames that resolve to internal IPs behind an external CDN/tunnel.
6. **No CAPTCHA solving, anti-bot evasion, or authenticated session management**:
   `crawl-kit` flags challenge/block responses (`403`, `429`, Cloudflare/Turnstile/DataDome markers) so callers can back off or escalate to a browser/Zyte tier, but it never solves CAPTCHAs, rotates residential proxies itself, or manages cookies/logins across requests.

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
