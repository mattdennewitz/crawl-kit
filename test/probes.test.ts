import { describe, expect, it, vi } from "vitest";
import type { FetchRequest, FetchResponse, Fetcher } from "../src/core/fetch/index.js";
import {
  COMMON_SITEMAP_PATHS,
  detectPlatformFromHtml,
  isLikelySpaShell,
  probeFeeds,
  probeHomepage,
  probePageData,
  probeSitemaps,
  probeStoreApis,
} from "../src/core/probe/index.js";

function makeMockFetcher(routes: Record<string, Partial<FetchResponse>>): {
  fetcher: Fetcher;
  calls: FetchRequest[];
} {
  const calls: FetchRequest[] = [];
  const fetcher: Fetcher = {
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      calls.push(request);
      const match = routes[request.url];
      if (!match) {
        return {
          status: 404,
          finalUrl: request.url,
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "",
          notModified: false,
          tierUsed: "http",
        };
      }
      return {
        status: match.status ?? 200,
        finalUrl: match.finalUrl ?? request.url,
        etag: match.etag ?? null,
        lastModified: match.lastModified ?? null,
        contentType: match.contentType ?? "text/html",
        body: match.body ?? "",
        notModified: match.notModified ?? false,
        tierUsed: match.tierUsed ?? "http",
        capturedJsonResponses: match.capturedJsonResponses,
        responseHeaders: match.responseHeaders,
      };
    },
  };
  return { fetcher, calls };
}

describe("Composable site and page probes", () => {
  it("probeHomepage detects Shopify storefront, feeds, robots.txt sitemaps, and crawl delay", async () => {
    const { fetcher } = makeMockFetcher({
      "https://wax.example.com/": {
        body: `
          <html><head>
            <title>Wax Shop</title>
            <script src="https://cdn.shopify.com/s/files/1/theme.js"></script>
            <link rel="alternate" type="application/atom+xml" href="/collections/all.atom" title="All" />
          </head><body><main>${"Vinyl records and tapes ".repeat(15)}</main></body></html>`,
      },
      "https://wax.example.com/robots.txt": {
        contentType: "text/plain",
        body: "User-agent: *\nCrawl-delay: 2\nSitemap: https://wax.example.com/sitemap.xml\n",
      },
    });

    const base = await probeHomepage("https://wax.example.com/", fetcher);
    expect(base.platform).toBe("shopify");
    expect(base.meta.title).toBe("Wax Shop");
    expect(base.robotsSitemaps).toEqual(["https://wax.example.com/sitemap.xml"]);
    expect(base.robotsCrawlDelayMs).toBe(2000);
    expect(base.discoveredFeeds).toHaveLength(1);
    expect(base.isLikelySpaShell).toBe(false);
  });

  it("probeFeeds, probeSitemaps, and probeStoreApis discover feeds, sitemaps, and Shopify JSON", async () => {
    const { fetcher } = makeMockFetcher({
      "https://wax.example.com/feed.xml": {
        contentType: "application/rss+xml",
        body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Wax Blog</title><item><title>Drop 1</title><link>https://wax.example.com/news/1</link><description>New stock arrived</description></item></channel></rss>`,
      },
      "https://wax.example.com/sitemap.xml": {
        contentType: "application/xml",
        body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://wax.example.com/sitemap_products_1.xml</loc></sitemap></sitemapindex>`,
      },
      "https://wax.example.com/products.json?limit=5": {
        contentType: "application/json",
        body: JSON.stringify({
          products: [
            {
              id: 1,
              handle: "ambient-lp",
              title: "Ambient LP",
              variants: [{ id: 10, price: "22.00" }],
            },
          ],
        }),
      },
    });

    const feedRes = await probeFeeds({
      finalUrl: "https://wax.example.com/",
      commonPaths: ["/feed", "/feed.xml"],
      fetcher,
    });
    expect(feedRes.feedUrl).toBe("https://wax.example.com/feed.xml");
    expect(feedRes.feedType).toBe("rss");
    expect(feedRes.itemCount).toBe(1);

    const sitemapRes = await probeSitemaps({
      baseUrl: "https://wax.example.com/",
      robotsSitemaps: ["https://wax.example.com/sitemap.xml"],
      fetcher,
    });
    expect(sitemapRes.kind).toBe("index");
    expect(sitemapRes.childSitemaps).toHaveLength(1);

    const apiRes = await probeStoreApis({
      baseUrl: "https://wax.example.com/",
      platform: "shopify",
      fetcher,
    });
    expect(apiRes.apiType).toBe("shopify_json");
    expect(apiRes.sampleProductUrls).toEqual(["https://wax.example.com/products/ambient-lp"]);
  });

  it("probePageData short-circuits on static JSON-LD without invoking browserFetcher", async () => {
    const { fetcher: staticFetcher } = makeMockFetcher({
      "https://wax.example.com/products/dub-lp": {
        body: `
          <html><head>
            <script type="application/ld+json">{"@type":"Product","name":"Dub LP","offers":{"@type":"Offer","price":"20.00"}}</script>
          </head><body><h1>Dub LP</h1><p>${"Heavyweight pressing. ".repeat(15)}</p></body></html>`,
      },
    });
    const browserSpy = vi.fn();
    const browserFetcher: Fetcher = { fetch: browserSpy };

    const result = await probePageData("https://wax.example.com/products/dub-lp", {
      staticFetcher,
      browserFetcher,
      targetJsonLdTypes: ["Product"],
    });

    expect(result.strategy).toBe("static_jsonld");
    expect(result.requiresBrowser).toBe(false);
    expect(result.jsonLdCount).toBe(1);
    expect(browserSpy).not.toHaveBeenCalled();
  });

  it("probePageData short-circuits on static JSON-LD with raw control-char newlines without escalating to browserFetcher", async () => {
    const { fetcher: staticFetcher } = makeMockFetcher({
      "https://wax.example.com/products/raw-newline-lp": {
        body: `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Raw Newline LP","description":"Side A\nSide B\r\nBonus dub"}</script></head><body><h1>Raw Newline LP</h1></body></html>`,
      },
    });
    const browserSpy = vi.fn();
    const browserFetcher: Fetcher = { fetch: browserSpy };

    const result = await probePageData("https://wax.example.com/products/raw-newline-lp", {
      staticFetcher,
      browserFetcher,
      targetJsonLdTypes: ["Product"],
    });

    expect(result.strategy).toBe("static_jsonld");
    expect(result.requiresBrowser).toBe(false);
    expect(result.jsonLdCount).toBe(1);
    expect(browserSpy).not.toHaveBeenCalled();
  });

  it("probePageData escalates SPA shells to browserFetcher and detects XHR JSON APIs", async () => {
    const { fetcher: staticFetcher } = makeMockFetcher({
      "https://spa-store.example.com/item/99": {
        body: `<html><head></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
      },
    });

    const { fetcher: browserFetcher } = makeMockFetcher({
      "https://spa-store.example.com/item/99": {
        tierUsed: "zyte_browser",
        body: `<html><body><div id="root"><h1>Loading...</h1></div></body></html>`,
        capturedJsonResponses: [
          {
            url: "https://spa-store.example.com/api/v2/products/99",
            status: 200,
            body: JSON.stringify({ id: 99, title: "Limited 12-inch", price: 18 }),
          },
        ],
      },
    });

    const result = await probePageData("https://spa-store.example.com/item/99", {
      staticFetcher,
      browserFetcher,
      targetJsonLdTypes: ["Product"],
    });

    expect(result.strategy).toBe("browser_xhr_json");
    expect(result.requiresBrowser).toBe(true);
    expect(result.tierUsed).toBe("zyte_browser");
    expect(result.discoveredJsonApiUrls).toEqual([
      "https://spa-store.example.com/api/v2/products/99",
    ]);
  });

  it("detectPlatformFromHtml prioritizes Substack over BigCartel links, detects custom-domain Bandcamp, reversed Ghost meta, and >48KB Next.js markers", () => {
    const substackWithShop = `
      <html><head><link rel="stylesheet" href="https://substackcdn.com/bundle.css" /></head>
      <body><p>Merch at <a href="https://label.bigcartel.com">BigCartel</a></p></body></html>`;
    expect(detectPlatformFromHtml(substackWithShop, "https://newsletter.example.com/")).toBe(
      "substack"
    );

    const customBandcamp = `
      <html><body data-tralbum="{}" class="bc-page-properties">
        <img src="https://f4.bcbits.com/img/a123_10.jpg" />
      </body></html>`;
    expect(detectPlatformFromHtml(customBandcamp, "https://shop.artistdomain.org/")).toBe(
      "bandcamp"
    );

    const reversedGhost = `<html><head><meta content="Ghost 5.8" name="generator" /></head></html>`;
    expect(detectPlatformFromHtml(reversedGhost, "https://zine.example.org/")).toBe("ghost");

    const largeNextHtml = `<html><body>${"x".repeat(55_000)}<script id="__NEXT_DATA__" type="application/json">{}</script></body></html>`;
    expect(detectPlatformFromHtml(largeNextHtml, "https://next-site.example.org/")).toBe("nextjs");
  });

  it("probePageData rejects bare ShopifyAnalytics/empty __NEXT_DATA__, filters XHR noise, handles 200 challenges, and supports RDFa", async () => {
    const { fetcher: shopifyShellStatic } = makeMockFetcher({
      "https://shop.example.org/products/tee": {
        body: `
          <html><head>
            <script>var ShopifyAnalytics = { meta: {} }; window.Shopify = { shop: "x" };</script>
            <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}}}</script>
          </head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
      },
    });
    const { fetcher: browserWithNoise } = makeMockFetcher({
      "https://shop.example.org/products/tee": {
        tierUsed: "zyte_browser",
        body: `<html><body><div id="root">Loading</div></body></html>`,
        capturedJsonResponses: [
          {
            url: "https://www.google-analytics.com/g/collect",
            status: 200,
            body: JSON.stringify({ ok: true }),
          },
          {
            url: "https://shop.example.org/cart.js",
            status: 200,
            body: JSON.stringify({ items: [] }),
          },
          {
            url: "https://api.segment.io/v1/t",
            status: 200,
            body: JSON.stringify({ success: true }),
          },
          {
            url: "https://shop.example.org/api/products/tee.json",
            status: 200,
            body: JSON.stringify({ id: "tee", title: "Label Tee", price: 30 }),
          },
        ],
      },
    });

    const res = await probePageData("https://shop.example.org/products/tee", {
      staticFetcher: shopifyShellStatic,
      browserFetcher: browserWithNoise,
      targetJsonLdTypes: ["Product"],
    });
    expect(res.strategy).toBe("browser_xhr_json");
    expect(res.discoveredJsonApiUrls).toEqual(["https://shop.example.org/api/products/tee.json"]);
    expect(res.capturedJsonResponses).toHaveLength(4);

    // 200 Cloudflare challenge must not be accepted as static_html
    const { fetcher: challengeFetcher } = makeMockFetcher({
      "https://blocked.example.org/item": {
        status: 200,
        body: `<html><head><title>Just a moment...</title></head><body>${"Checking your browser ".repeat(20)}<script>window._cf_chl_opt={};</script></body></html>`,
      },
    });
    const challengeRes = await probePageData("https://blocked.example.org/item", {
      staticFetcher: challengeFetcher,
    });
    expect(challengeRes.strategy).toBe("none");
    expect(challengeRes.requiresBrowser).toBe(true);

    // RDFa detection
    const { fetcher: rdfaFetcher } = makeMockFetcher({
      "https://rdfa.example.org/release/1": {
        body: `<html><body><div vocab="https://schema.org/" typeof="Product"><span property="name">RDFa Tape</span></div></body></html>`,
      },
    });
    const rdfaRes = await probePageData("https://rdfa.example.org/release/1", {
      staticFetcher: rdfaFetcher,
      targetJsonLdTypes: ["Product"],
    });
    expect(rdfaRes.strategy).toBe("static_microdata");
    expect(rdfaRes.microdataCount).toBe(1);
    expect(rdfaRes.structuredData?.rdfa.Product).toHaveLength(1);
  });

  it("probeSitemaps passes decompressGzip and maxBytes, and probeStoreApis includes sampleProducts and probes WooCommerce for WordPress", async () => {
    const { fetcher, calls } = makeMockFetcher({
      "https://wp.example.org/sitemap.xml": {
        contentType: "application/xml",
        body: "<urlset><url><loc>https://wp.example.org/product/dub-1</loc></url></urlset>",
      },
      "https://wp.example.org/wp-json/wc/store/v1/products?per_page=5": {
        contentType: "application/json",
        body: JSON.stringify([{ slug: "dub-1" }]),
      },
      "https://shop.example.org/products.json?limit=5": {
        contentType: "application/json",
        body: JSON.stringify({
          products: [{ id: 7, handle: "tape-7", title: "Tape 7", variants: [{ id: 70 }] }],
        }),
      },
    });

    const smRes = await probeSitemaps({
      baseUrl: "https://wp.example.org/",
      maxBytes: 5_000_000,
      fetcher,
    });
    expect(smRes.kind).toBe("urlset");
    expect(calls[0]?.decompressGzip).toBe(true);
    expect(calls[0]?.maxBytes).toBe(5_000_000);

    const wooRes = await probeStoreApis({
      baseUrl: "https://wp.example.org/",
      platform: "wordpress",
      fetcher,
    });
    expect(wooRes.apiType).toBe("woocommerce_store_api");
    expect(wooRes.sampleProductUrls).toEqual(["https://wp.example.org/product/dub-1/"]);

    const shopifyRes = await probeStoreApis({
      baseUrl: "https://shop.example.org/",
      platform: "shopify",
      fetcher,
    });
    expect(shopifyRes.sampleProducts).toHaveLength(1);
    expect(shopifyRes.sampleProducts?.[0]?.variants[0]?.available).toBeNull();
  });

  it("avoids ReDoS in detectPlatformFromHtml/isLikelySpaShell and prevents body-copy Substack false positives", async () => {
    const start = Date.now();
    const evilMeta = `<meta name="generator" `.repeat(20_000);
    expect(detectPlatformFromHtml(evilMeta, "https://blog.example.org/")).toBe("unknown");

    const evilScript = "<script>".repeat(20_000);
    const evilHome = await probeHomepage(
      "https://spa-evil.example.org/",
      makeMockFetcher({
        "https://spa-evil.example.org/": { body: evilScript },
      }).fetcher,
      { fetchRobots: false }
    );
    expect(evilHome.isLikelySpaShell).toBe(false);

    const blogMentioningSubstack = `<html><head><title>Music Blog</title></head><body>${"<p>Review copy. </p>".repeat(3000)}<a href="https://someone.substack.com/subscribe">Subscribe</a><img src="https://substackcdn.com/img.jpg"/></body></html>`;
    expect(detectPlatformFromHtml(blogMentioningSubstack, "https://musicblog.example.org/")).toBe(
      "unknown"
    );

    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("probeHomepage preserves hostname platform detection on HTTP >= 400", async () => {
    const { fetcher } = makeMockFetcher({
      "https://label.substack.com/": { status: 403, body: "Forbidden" },
      "https://vinyl.myshopify.com/": { status: 503, body: "Unavailable" },
    });

    const sub = await probeHomepage("https://label.substack.com/", fetcher, { fetchRobots: false });
    expect(sub.status).toBe(403);
    expect(sub.platform).toBe("substack");

    const shop = await probeHomepage("https://vinyl.myshopify.com/", fetcher, {
      fetchRobots: false,
    });
    expect(shop.status).toBe(503);
    expect(shop.platform).toBe("shopify");
  });

  it("probePageData ignores empty JSON-LD and read-only window.__INITIAL_STATE__, while detecting real assignments", async () => {
    const { fetcher: emptyLdFetcher } = makeMockFetcher({
      "https://empty-ld.example.org/item": {
        body: `<html><head>
          <script type="application/ld+json">{}</script>
          <script type="application/ld+json">{"@context":"https://schema.org","@graph":[]}</script>
          <script>const s = window.__INITIAL_STATE__ || {}; window.__INITIAL_STATE__ = window.__INITIAL_STATE__ || {};</script>
        </head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
      },
    });

    const emptyRes = await probePageData("https://empty-ld.example.org/item", {
      staticFetcher: emptyLdFetcher,
    });
    expect(emptyRes.strategy).toBe("none");
    expect(emptyRes.jsonLdCount).toBe(0);
    expect(emptyRes.requiresBrowser).toBe(true);

    const { fetcher: populatedStateFetcher } = makeMockFetcher({
      "https://state.example.org/item": {
        body: `<html><head>
          <script>window.__INITIAL_STATE__ = {"product":{"id":42,"title":"Dub Plate"}};</script>
        </head><body><div id="root"></div></body></html>`,
      },
    });
    const stateRes = await probePageData("https://state.example.org/item", {
      staticFetcher: populatedStateFetcher,
    });
    expect(stateRes.strategy).toBe("static_embedded_json");
  });

  it("probeSitemaps continues past empty <urlset/>, defaults maxBytes to 4 MiB, and probeStoreApis validates WooCommerce permalinks", async () => {
    const { fetcher, calls } = makeMockFetcher({
      "https://shop.example.org/sitemap.xml": {
        contentType: "application/xml",
        body: "<urlset/>",
      },
      "https://shop.example.org/sitemap_index.xml": {
        contentType: "application/xml",
        body: "<sitemapindex/>",
      },
      "https://shop.example.org/sitemap_products_1.xml": {
        contentType: "application/xml",
        body: "<urlset><url><loc>https://shop.example.org/products/dub-1</loc></url></urlset>",
      },
      "https://shop.example.org/wp-json/wc/store/v1/products?per_page=5": {
        contentType: "application/json",
        body: JSON.stringify([
          { permalink: "http:evil", slug: "safe-slug" },
          { permalink: "https://shop.example.org/product/valid/", slug: "valid" },
        ]),
      },
    });

    const smRes = await probeSitemaps({
      baseUrl: "https://shop.example.org/",
      fetcher,
    });
    expect(smRes.sitemapUrl).toBe("https://shop.example.org/sitemap_products_1.xml");
    expect(smRes.totalEntries).toBe(1);
    expect(calls[0]?.maxBytes).toBe(4 * 1024 * 1024);

    // If all candidates are empty, falls back to the first empty sitemap
    const { fetcher: emptyOnlyFetcher } = makeMockFetcher({
      "https://empty.example.org/sitemap.xml": {
        contentType: "application/xml",
        body: "<urlset/>",
      },
    });
    const emptySm = await probeSitemaps({
      baseUrl: "https://empty.example.org/",
      commonPaths: ["/sitemap.xml", "/sitemap_index.xml"],
      fetcher: emptyOnlyFetcher,
    });
    expect(emptySm.sitemapUrl).toBe("https://empty.example.org/sitemap.xml");
    expect(emptySm.kind).toBe("urlset");
    expect(emptySm.totalEntries).toBe(0);

    const wooRes = await probeStoreApis({
      baseUrl: "https://shop.example.org/",
      platform: "woocommerce",
      fetcher,
    });
    expect(wooRes.sampleProductUrls).toEqual([
      "https://shop.example.org/product/safe-slug/",
      "https://shop.example.org/product/valid/",
    ]);
  });

  it("handles quoted '>' and attribute-like content in detectPlatformFromHtml/isLikelySpaShell and escalates chrome-heavy SPA shells", async () => {
    // Must not match name=generator inside another attribute's quoted value
    expect(
      detectPlatformFromHtml(
        '<meta content="WordPress tips with name=generator " name="description">'
      )
    ).toBe("unknown");

    // Must handle '>' inside quoted attribute values
    expect(detectPlatformFromHtml('<meta content="WordPress > 6.0" name="generator">')).toBe(
      "wordpress"
    );
    expect(isLikelySpaShell('<div data-x=">" id="root"></div>')).toBe(true);

    // Chrome-heavy SPA shell (many words in <header><nav> + <footer>, empty <div id="root">) must escalate
    const navLinks = Array.from(
      { length: 30 },
      (_, i) => `<a href="/cat/${i}">Category ${i} Vinyl</a>`
    ).join(" ");
    const chromeHeavySpa = `<html><head><title>Record Shop</title></head><body><header><nav>${navLinks}</nav></header><main><div id="root"></div></main><footer><p>Copyright 2026 Indie Record Store. Privacy Policy. Terms of Service. Shipping Info. Contact Us.</p></footer><script type="module" src="/assets/index.js"></script></body></html>`;

    const { fetcher: spaStatic } = makeMockFetcher({
      "https://spa-records.example.org/releases/1": { body: chromeHeavySpa },
    });
    const spaRes = await probePageData("https://spa-records.example.org/releases/1", {
      staticFetcher: spaStatic,
    });
    expect(spaRes.strategy).toBe("none");
    expect(spaRes.requiresBrowser).toBe(true);

    // Empty __NUXT_DATA__ must not shadow a populated window.__NUXT__ assignment
    const { fetcher: nuxtFetcher } = makeMockFetcher({
      "https://nuxt.example.org/item/1": {
        body: `<html><head>
          <script id="__NUXT_DATA__" type="application/json">[]</script>
          <script>window.__NUXT__ = {"data":[{"title":"Dub LP"}]};</script>
        </head><body><div id="__nuxt"></div></body></html>`,
      },
    });
    const nuxtRes = await probePageData("https://nuxt.example.org/item/1", {
      staticFetcher: nuxtFetcher,
    });
    expect(nuxtRes.strategy).toBe("static_embedded_json");
  });

  it("detects Substack subscribe link in body, ignores HTML comments, handles Turkish İ in isLikelySpaShell, and skips null WooCommerce items", async () => {
    // 1. Substack subscribe link inside <body> (beyond <head>)
    expect(
      detectPlatformFromHtml(
        '<html><head><title>Writer</title></head><body><a href="https://writer.substack.com/subscribe">Subscribe</a></body></html>'
      )
    ).toBe("substack");

    // 2. HTML comments must not trigger generator/platform detection
    expect(
      detectPlatformFromHtml(
        '<html><head><!-- <meta name="generator" content="WordPress 6.6"> --></head><body>Plain site</body></html>'
      )
    ).toBe("unknown");

    // 3. Turkish İ in <title> must not shift head slice indices in isLikelySpaShell
    expect(
      isLikelySpaShell(
        '<html><head><title>İstanbul Synth</title></head><body><div id="root"></div></body></html>'
      )
    ).toBe(true);

    // 4. Null element inside WooCommerce product array must not crash probeStoreApis
    const { fetcher: wooNullFetcher } = makeMockFetcher({
      "https://shop.example.org/wp-json/wc/store/v1/products?per_page=5": {
        contentType: "application/json",
        body: JSON.stringify([
          null,
          { permalink: "https://shop.example.org/product/synth-1/", slug: "synth-1" },
        ]),
      },
    });
    const wooRes = await probeStoreApis({
      baseUrl: "https://shop.example.org/",
      platform: "woocommerce",
      fetcher: wooNullFetcher,
    });
    expect(wooRes.sampleCount).toBe(1);
    expect(wooRes.sampleProductUrls).toEqual(["https://shop.example.org/product/synth-1/"]);
    expect(wooRes.sampleWooCommerceProducts).toHaveLength(1);
    expect(wooRes.sampleWooCommerceProducts?.[0]?.slug).toBe("synth-1");

    // probePageData must NOT escalate permanent Shopify /password lockouts
    const { fetcher: passwordLockoutStatic } = makeMockFetcher({
      "https://locked.myshopify.com/products/lp": {
        status: 200,
        finalUrl: "https://locked.myshopify.com/password",
        body: '<form action="/password"><input type="hidden" name="form_type" value="storefront_password" /></form>',
      },
    });
    const browserSpy = vi.fn();
    const lockedResult = await probePageData("https://locked.myshopify.com/products/lp", {
      staticFetcher: passwordLockoutStatic,
      browserFetcher: { fetch: browserSpy },
    });
    expect(lockedResult.strategy).toBe("none");
    expect(lockedResult.requiresBrowser).toBe(false);
    expect(browserSpy).not.toHaveBeenCalled();

    // probePageData escalates AWS WAF HTTP 202 challenge to browserFetcher
    const { fetcher: awsWafStatic } = makeMockFetcher({
      "https://aws.example.org/products/lp": {
        status: 202,
        body: "",
        responseHeaders: { "x-amzn-waf-action": "challenge" },
      },
    });
    const { fetcher: awsWafBrowser } = makeMockFetcher({
      "https://aws.example.org/products/lp": {
        status: 200,
        tierUsed: "zyte_browser",
        body: `<html><head><script type="application/ld+json">{"@type":"Product","name":"AWS Synth"}</script></head><body><h1>AWS Synth</h1><p>${"Warm analog sound. ".repeat(20)}</p></body></html>`,
      },
    });
    const awsRes = await probePageData("https://aws.example.org/products/lp", {
      staticFetcher: awsWafStatic,
      browserFetcher: awsWafBrowser,
    });
    expect(awsRes.requiresBrowser).toBe(true);
    expect(awsRes.strategy).toBe("browser_dom");

    // probePageData does NOT escalate Anubis PoW gates or Queue-it waiting rooms
    const { fetcher: anubisStatic } = makeMockFetcher({
      "https://indie.example.org/post": {
        status: 200,
        body: '<div id="anubis_challenge"></div>',
      },
    });
    const nonEscSpy = vi.fn();
    const anubisRes = await probePageData("https://indie.example.org/post", {
      staticFetcher: anubisStatic,
      browserFetcher: { fetch: nonEscSpy },
    });
    expect(anubisRes.strategy).toBe("none");
    expect(anubisRes.requiresBrowser).toBe(false);
    expect(nonEscSpy).not.toHaveBeenCalled();

    const { fetcher: queueItStatic } = makeMockFetcher({
      "https://drop.example.org/item": {
        status: 200,
        finalUrl: "https://drop.queue-it.net/?c=drop",
        body: "<html><body>Waiting room</body></html>",
      },
    });
    const queueItRes = await probePageData("https://drop.example.org/item", {
      staticFetcher: queueItStatic,
      browserFetcher: { fetch: nonEscSpy },
    });
    expect(queueItRes.strategy).toBe("none");
    expect(queueItRes.requiresBrowser).toBe(false);
    expect(nonEscSpy).not.toHaveBeenCalled();
  });

  it("fingerprints Shopware, Magento, BigCommerce, and Wix and probes expanded COMMON_SITEMAP_PATHS by default", async () => {
    expect(
      detectPlatformFromHtml(
        '<html><head><link rel="stylesheet" href="/bundles/storefront/assets/css/app.css" /></head><body><div class="sw-cms-section"></div></body></html>'
      )
    ).toBe("shopware");
    expect(
      detectPlatformFromHtml(
        '<html><head><meta name="generator" content="Shopware 6" /></head></html>'
      )
    ).toBe("shopware");

    expect(
      detectPlatformFromHtml(
        '<html><body><script type="text/x-magento-init">{"*":{"Magento_Catalog/js/catalog-add-to-cart":{}}}</script></body></html>'
      )
    ).toBe("magento");
    expect(
      detectPlatformFromHtml(
        '<html><head><script src="/static/frontend/Vendor/theme/en_US/requirejs/require.js"></script></head></html>'
      )
    ).toBe("magento");
    expect(
      detectPlatformFromHtml(
        '<html><head><script src="/static/frontend/app.js"></script></head></html>'
      )
    ).toBe("unknown");

    expect(detectPlatformFromHtml("", "https://synthshop.mybigcommerce.com/")).toBe("bigcommerce");
    expect(
      detectPlatformFromHtml(
        '<html><head><img src="https://cdn11.bigcommerce.com/s-abc123/images/stencil/logo.png" /></head></html>'
      )
    ).toBe("bigcommerce");

    expect(detectPlatformFromHtml("", "https://artist.wixsite.com/store")).toBe("wix");
    expect(
      detectPlatformFromHtml(
        '<html><head><meta name="generator" content="Wix.com Website Builder" /><script src="https://static.wixstatic.com/app.js"></script></head></html>'
      )
    ).toBe("wix");

    // Expanded COMMON_SITEMAP_PATHS are present and reachable with default maxCandidates
    expect(COMMON_SITEMAP_PATHS).toContain("/xmlsitemap.php");
    expect(COMMON_SITEMAP_PATHS).toContain("/store-products-sitemap.xml");
    expect(COMMON_SITEMAP_PATHS).toContain("/sitemaps/sitemap.xml");
    expect(COMMON_SITEMAP_PATHS).toContain("/sitemap.ols.xml");

    const { fetcher: olsFetcher } = makeMockFetcher({
      "https://ols-shop.example.org/sitemap.ols.xml": {
        contentType: "application/xml",
        body: "<urlset><url><loc>https://ols-shop.example.org/product/1</loc></url></urlset>",
      },
    });
    const olsRes = await probeSitemaps({
      baseUrl: "https://ols-shop.example.org/",
      fetcher: olsFetcher,
    });
    expect(olsRes.sitemapUrl).toBe("https://ols-shop.example.org/sitemap.ols.xml");
    expect(olsRes.totalEntries).toBe(1);
  });
});
