import { describe, expect, it, vi } from "vitest";
import {
  ECOMMERCE_TRACKING_PARAMS,
  MAX_FUTURE_PUBLISH_SKEW_MS,
  canonicalizeArticleUrl,
  canonicalizeUrl,
  chunkMarkdownForEmbedding,
  clampPublishedAtDate,
  clampPublishedAtIso,
  decodeHtmlEntities,
  decodeHtmlText,
  discoverFeedsFromHtml,
  estimateTokens,
  extractDocumentFromHtml,
  extractHreflangAlternates,
  extractHtmlTagAttribute,
  extractLinksFromIndex,
  extractSubstackPostSlug,
  htmlToMarkdown,
  isFullContentFeed,
  isNonHtmlAssetUrl,
  isNonProductChildSitemapUrl,
  isSameRegistrableDomain,
  parseFeed,
  parseHtmlDocument,
  pickPreferredLocaleUrl,
  resolveAbsoluteHttpUrl,
  splitMarkdownForExtraction,
  stripHtmlToText,
} from "../src/core/parse/index.js";
import {
  computeAdaptivePollInterval,
  computeFailureBackoff,
  detectSubstackSlug,
  extractSiteIdentity,
} from "../src/core/policy/index.js";
import { ContextDevApiError, searchContextDev } from "../src/core/search/index.js";

describe("url.ts utilities", () => {
  it("canonicalizes URLs, strips tracking params case-insensitively, clears :80 on HTTP->HTTPS upgrade, and trims trailing slashes", () => {
    expect(
      canonicalizeUrl("http://www.Example.COM:80/products/dub-01///?UTM_SOURCE=ig&b=2&a=1#frag")
    ).toBe("https://example.com/products/dub-01?a=1&b=2");

    expect(
      canonicalizeUrl(
        "https://shop.example.com/items/lp/?fbclid=1&srsltid=2&_pos=1&_sid=abc&currency=EUR&country=DE&keep=yes",
        { trackingParams: ECOMMERCE_TRACKING_PARAMS }
      )
    ).toBe("https://shop.example.com/items/lp?keep=yes");
    expect(ECOMMERCE_TRACKING_PARAMS).toContain("currency");
    expect(ECOMMERCE_TRACKING_PARAMS).toContain("country");

    expect(
      canonicalizeArticleUrl("https://label.substack.com/p/release-notes?utm_source=rss&r=xyz")
    ).toBe("https://label.substack.com/p/release-notes");
  });

  it("resolves absolute HTTP(S) URLs, checks registrable domains with two-label public suffixes, and filters assets/child sitemaps", () => {
    expect(resolveAbsoluteHttpUrl("/products/maths", "https://shop.example.org/p/1")).toBe(
      "https://shop.example.org/products/maths"
    );
    expect(resolveAbsoluteHttpUrl("//cdn.example.org/a.jpg", "https://shop.example.org/")).toBe(
      "https://cdn.example.org/a.jpg"
    );
    expect(resolveAbsoluteHttpUrl("javascript:alert(1)", "https://shop.example.org/")).toBeNull();
    expect(resolveAbsoluteHttpUrl("mailto:hi@example.org", "https://shop.example.org/")).toBeNull();
    expect(resolveAbsoluteHttpUrl("   ", "https://shop.example.org/")).toBeNull();

    // Registrable domain checks including common two-label public suffixes and IP literals
    expect(
      isSameRegistrableDomain("https://eu.shop.example.com/a", "https://www.example.com/")
    ).toBe(true);
    expect(isSameRegistrableDomain("https://eu.store.co.uk/a", "https://www.store.co.uk/")).toBe(
      true
    );
    expect(isSameRegistrableDomain("https://other.co.uk/a", "https://store.co.uk/")).toBe(false);
    expect(isSameRegistrableDomain("https://m.shop.com.au/a", "https://shop.com.au/")).toBe(true);
    expect(isSameRegistrableDomain("https://other.com.au/a", "https://shop.com.au/")).toBe(false);
    expect(isSameRegistrableDomain("https://sub.brand.co.jp/a", "https://brand.co.jp/")).toBe(true);
    expect(
      isSameRegistrableDomain("https://shop-b.myshopify.com/p/1", "https://shop-a.myshopify.com/")
    ).toBe(false);
    expect(
      isSameRegistrableDomain(
        "https://eu.shop-a.myshopify.com/p/1",
        "https://shop-a.myshopify.com/"
      )
    ).toBe(true);
    expect(
      isSameRegistrableDomain("https://label-a.bandcamp.com/", "https://label-b.bandcamp.com/")
    ).toBe(false);
    expect(
      isSameRegistrableDomain("https://pub-a.substack.com/", "https://pub-b.substack.com/")
    ).toBe(false);
    expect(isSameRegistrableDomain("http://1.2.3.4/a", "http://5.6.3.4/b")).toBe(false);
    expect(isSameRegistrableDomain("http://1.2.3.4/a", "http://1.2.3.4/b")).toBe(true);
    expect(isSameRegistrableDomain("javascript:alert(1)", "https://example.com/")).toBe(false);

    // Non-HTML asset URL triage
    expect(isNonHtmlAssetUrl("https://shop.example.org/manual.pdf?dl=1")).toBe(true);
    expect(isNonHtmlAssetUrl("https://shop.example.org/img/cover.WEBP")).toBe(true);
    expect(isNonHtmlAssetUrl("/assets/bundle.js")).toBe(true);
    expect(isNonHtmlAssetUrl("https://shop.example.org/products/synth.html")).toBe(false);
    expect(isNonHtmlAssetUrl("https://shop.example.org/products/synth")).toBe(false);

    // Non-product child sitemap triage
    expect(isNonProductChildSitemapUrl("https://shop.example.org/post-sitemap.xml")).toBe(true);
    expect(isNonProductChildSitemapUrl("https://shop.example.org/post-sitemap-1.xml")).toBe(true);
    expect(isNonProductChildSitemapUrl("https://shop.example.org/category_sitemap_2.xml")).toBe(
      true
    );
    expect(isNonProductChildSitemapUrl("https://shop.example.org/product_cat-sitemap.xml")).toBe(
      true
    );
    expect(isNonProductChildSitemapUrl("https://shop.example.org/sitemap_blogs_1.xml")).toBe(true);
    expect(isNonProductChildSitemapUrl("https://shop.example.org/sitemap_collections_1.xml")).toBe(
      true
    );
    expect(
      isNonProductChildSitemapUrl("https://shop.example.org/wp-sitemap-taxonomies-category-1.xml")
    ).toBe(true);
    expect(
      isNonProductChildSitemapUrl("https://shop.example.org/xmlsitemap.php?type=categories&page=1")
    ).toBe(true);

    expect(isNonProductChildSitemapUrl("https://shop.example.org/product-sitemap.xml")).toBe(false);
    expect(isNonProductChildSitemapUrl("https://shop.example.org/sitemap_products_1.xml")).toBe(
      false
    );
    expect(
      isNonProductChildSitemapUrl("https://shop.example.org/wp-sitemap-posts-product-1.xml")
    ).toBe(false);
    expect(
      isNonProductChildSitemapUrl("https://shop.example.org/xmlsitemap.php?type=products&page=1")
    ).toBe(false);
  });

  it("extracts hreflang alternates and picks preferred locale URLs", () => {
    const html = `<html><head>
      <link rel="alternate" hreflang="de-DE" href="/de/synth" />
      <link rel="alternate nofollow" hreflang="en-GB" href="https://shop.example.org/uk/synth" />
      <link rel="alternate" hreflang="en" href="https://shop.example.org/en/synth" />
      <link rel="alternate" hreflang="fr" href="javascript:alert(1)" />
      <link rel="canonical" href="https://shop.example.org/en/synth" />
    </head></html>`;

    const alternates = extractHreflangAlternates(html, "https://shop.example.org/de/synth");
    expect(alternates).toEqual([
      { hreflang: "de-de", href: "https://shop.example.org/de/synth" },
      { hreflang: "en-gb", href: "https://shop.example.org/uk/synth" },
      { hreflang: "en", href: "https://shop.example.org/en/synth" },
    ]);
    expect(extractHreflangAlternates(parseHtmlDocument(html), "https://shop.example.org/")).toEqual(
      alternates
    );

    expect(pickPreferredLocaleUrl(alternates, "en-GB")).toBe("https://shop.example.org/uk/synth");
    expect(pickPreferredLocaleUrl(alternates, "de_DE")).toBe("https://shop.example.org/de/synth");
    expect(pickPreferredLocaleUrl(alternates, "en-US")).toBe("https://shop.example.org/en/synth");
    expect(
      pickPreferredLocaleUrl(
        [{ hreflang: "en-gb", href: "https://shop.example.org/uk/synth" }],
        "en-US"
      )
    ).toBe("https://shop.example.org/uk/synth");
    expect(pickPreferredLocaleUrl(alternates, "ja")).toBeNull();
    expect(pickPreferredLocaleUrl(alternates, null)).toBeNull();
  });

  it("clamps future publication dates within skew and handles invalid inputs", () => {
    const now = new Date("2026-12-10T12:00:00.000Z");
    expect(clampPublishedAtIso("2026-12-09T00:00:00Z", now)).toBe("2026-12-09T00:00:00.000Z");
    expect(clampPublishedAtIso("2027-01-01T00:00:00Z", now)).toBe(now.toISOString());
    expect(clampPublishedAtIso("invalid-date", now)).toBe(now.toISOString());

    const withinSkew = new Date(now.getTime() + MAX_FUTURE_PUBLISH_SKEW_MS - 1_000);
    expect(clampPublishedAtDate(withinSkew, now).toISOString()).toBe(withinSkew.toISOString());
  });
});

describe("entities.ts utilities", () => {
  it("decodes single and double-encoded HTML5 entities strictly while preserving bare ampersands", () => {
    expect(decodeHtmlEntities("A &amp;#038; B\nLine 2 &mdash; End")).toBe("A & B\nLine 2 — End");
    expect(decodeHtmlEntities("https://example.org/?a=1&copy=2")).toBe(
      "https://example.org/?a=1&copy=2"
    );
    expect(decodeHtmlText("  AT&T  &#038;  R&amp;B&nbsp;Club  ")).toBe("AT&T & R&B Club");
  });
});

describe("chunker.ts utilities", () => {
  it("estimates tokens, chunks markdown with overlap, and splits long documents by headings", () => {
    expect(estimateTokens("12345678")).toBe(2);
    expect(chunkMarkdownForEmbedding("   ")).toEqual([]);

    const para = "Sub-bass pressure across four dub plates. ".repeat(30);
    const md = `# Overview\n\n## Part One\n\n${para}\n\n## Part Two\n\n${para}`;
    const chunks = chunkMarkdownForEmbedding(md, 150, 30);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]?.index).toBe(0);

    const windows = splitMarkdownForExtraction(md, 200, 180);
    expect(windows.length).toBeGreaterThan(1);
  });
});

describe("scheduling.ts utilities", () => {
  it("clamps adaptive poll intervals and guards NaN/non-finite inputs", () => {
    expect(computeAdaptivePollInterval(120, 3)).toBe(102);
    expect(computeAdaptivePollInterval(60, 5, { minMins: 60 })).toBe(60);
    expect(computeAdaptivePollInterval(700, 0, { maxMins: 720 })).toBe(720);
    expect(computeAdaptivePollInterval(Number.NaN, Number.NaN)).toBe(60);
    expect(computeAdaptivePollInterval(1000, 0, { minMins: 60, maxMins: 300 })).toBe(300);

    expect(computeFailureBackoff(0, "active")).toEqual({
      failures: 1,
      backoffMins: 120,
      nextMode: "active",
    });
    expect(computeFailureBackoff(9, "active")).toEqual({
      failures: 10,
      backoffMins: 7680,
      nextMode: "paused_probe",
    });
    expect(computeFailureBackoff(Number.NaN, "active")).toEqual({
      failures: 1,
      backoffMins: 120,
      nextMode: "active",
    });
  });
});

describe("site-identity.ts utilities", () => {
  it("normalizes trailing dots and www prefixes, recognizes Bandcamp/Buttondown/Substack/Medium, and handles case-insensitive exclusions", () => {
    expect(detectSubstackSlug("https://www.DeepCuts.substack.com./p/one")).toBe("deepcuts");
    expect(detectSubstackSlug("https://www.substack.com/")).toBeNull();

    const bandcamp = extractSiteIdentity("https://LabelName.bandcamp.com./album/dub");
    expect(bandcamp?.isMultiTenant).toBe(true);
    expect(bandcamp?.siteKey).toBe("labelname.bandcamp.com");

    const buttondown = extractSiteIdentity("https://newsletter.buttondown.com/");
    expect(buttondown?.isMultiTenant).toBe(true);

    expect(extractSiteIdentity("https://shop.mybigcommerce.com/")?.isMultiTenant).toBe(true);
    expect(extractSiteIdentity("https://artist.wixsite.com/store")?.isMultiTenant).toBe(true);
    expect(extractSiteIdentity("https://studio.squarespace.com/")?.isMultiTenant).toBe(true);

    const mediumProfile = extractSiteIdentity("https://medium.com/ElectronicMusic/post-1");
    expect(mediumProfile?.siteKey).toBe("medium.com/electronicmusic");
    expect(mediumProfile?.isExcluded).toBe(false);

    const mediumGeneric = extractSiteIdentity("https://medium.com/TAG/techno");
    expect(mediumGeneric?.isExcluded).toBe(true);

    const excluded = extractSiteIdentity("https://sub.Facebook.COM./page", {
      excludedDomains: new Set(["facebook.com"]),
    });
    expect(excluded?.isExcluded).toBe(true);
  });
});

describe("context-dev.ts utilities", () => {
  it("posts search payloads with auth header and throws ContextDevApiError on HTTP error", async () => {
    const fetchOk = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ results: [{ title: "Test", url: "https://example.org" }] }), {
        status: 200,
      })
    );
    const res = await searchContextDev("secret-key", "ambient vinyl", {
      includeDomains: ["example.org"],
      maxResults: 5,
      fetchFn: fetchOk,
    });
    expect(res.results).toHaveLength(1);
    expect(fetchOk).toHaveBeenCalledTimes(1);

    const fetchErr = vi.fn().mockResolvedValue(new Response("rate limited", { status: 429 }));
    await expect(
      searchContextDev("secret-key", "ambient vinyl", { fetchFn: fetchErr })
    ).rejects.toBeInstanceOf(ContextDevApiError);
  });
});

describe("feed-parser.ts & html-extract.ts edge cases", () => {
  it("resolves relative RSS links, handles multi-author Atom entries, and requires items array in JSON Feed", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Zine</title>
      <item><title>Post 1</title><link>/posts/one</link><description>Hello world</description></item>
      <item><title>Bad Link</title><link>javascript:alert(1)</link><description>Skip</description></item>
    </channel></rss>`;
    const parsedRss = parseFeed(rss, "https://zine.example.org/rss.xml");
    expect(parsedRss.items).toHaveLength(1);
    expect(parsedRss.items[0]?.url).toBe("https://zine.example.org/posts/one");

    const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
      <entry>
        <title>Collab</title>
        <link rel="alternate" href="/collab" />
        <author><name>Alice</name></author>
        <author><name>Bob</name></author>
        <updated>2026-12-01T00:00:00Z</updated>
        <summary>Body</summary>
      </entry>
    </feed>`;
    const parsedAtom = parseFeed(atom, "https://atom.example.org/feed.xml");
    expect(parsedAtom.items[0]?.author).toBe("Alice, Bob");
    expect(isFullContentFeed(parsedAtom.items)).toBe(false);

    expect(() =>
      parseFeed(JSON.stringify({ title: "Not a feed" }), "https://x.org/f.json")
    ).toThrow(/Unsupported or unrecognized feed format/);
    expect(discoverFeedsFromHtml("<html></html>", "https://x.org")).toEqual([]);
  });

  it("extracts links before Readability strips nav/footer, skips head/title/template in markdown, and guards invalid regex in extractLinksFromIndex", () => {
    const html = `
      <html><head><title>Page Title</title></head>
      <body>
        <header><nav><a href="https://shop.example.org/buy">Nav Link</a></nav></header>
        <template><p>Hidden template content</p></template>
        <article><h1>Review</h1><p>${"Deep dubby textures and warm analog delay. ".repeat(10)}</p></article>
      </body></html>`;

    expect(
      htmlToMarkdown("<head><title>Hide</title></head><template>Hide</template><p>Keep</p>")
    ).toBe("Keep");

    const doc = extractDocumentFromHtml(html, "https://zine.example.org/review", {
      extractLinks: (d) =>
        Array.from(d.querySelectorAll("a[href]")).map((el) => el.getAttribute("href") ?? ""),
    });
    expect(doc.links).toEqual(["https://shop.example.org/buy"]);

    const indexHtml = `
      <a href="/releases/first-album#tracklist">One</a>
      <a href="/releases/first-album#reviews">One dup</a>
      <a href="javascript:void(0)">JS</a>
    `;
    expect(extractLinksFromIndex(indexHtml, "https://zine.example.org/")).toEqual([
      "https://zine.example.org/releases/first-album",
    ]);
    expect(
      extractLinksFromIndex(indexHtml, "https://zine.example.org/", { patternRegex: "[invalid" })
    ).toEqual([]);
  });

  it("does not resolve RSS guid isPermaLink=false or non-HTTP guid/id as relative URLs", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Zine</title>
      <item><title>Opaque False</title><guid isPermaLink="false">post-12345</guid><description>Skip</description></item>
      <item><title>False URL</title><guid isPermaLink="false">https://zine.example.org/skip</guid><description>Skip</description></item>
      <item><title>Opaque Default</title><guid>urn:uuid:abc-123</guid><description>Skip</description></item>
      <item><title>Valid Permalink</title><guid>https://zine.example.org/posts/valid</guid><description>Keep</description></item>
    </channel></rss>`;
    const parsed = parseFeed(rss, "https://zine.example.org/rss.xml");
    expect(parsed.items.map((i) => i.url)).toEqual(["https://zine.example.org/posts/valid"]);

    const jsonFeed = JSON.stringify({
      title: "JSON Zine",
      items: [
        { id: "12345", title: "No URL" },
        { id: "https://zine.example.org/posts/json-valid", title: "Valid ID URL" },
        {
          url: "",
          external_url: "https://zine.example.org/posts/from-external",
          title: "Empty Primary URL",
        },
      ],
    });
    const parsedJson = parseFeed(jsonFeed, "https://zine.example.org/feed.json");
    expect(parsedJson.items.map((i) => i.url)).toEqual([
      "https://zine.example.org/posts/json-valid",
      "https://zine.example.org/posts/from-external",
    ]);
  });

  it("stripHtmlToText preserves literal '<' text, handles '>' in quoted attributes, nested <svg>, and unclosed <nav> linearly", () => {
    expect(stripHtmlToText("<p>Tickets cost < $20 at the door. Doors open at 8pm.</p>")).toBe(
      "Tickets cost < $20 at the door. Doors open at 8pm."
    );
    expect(stripHtmlToText("Price < 10 dollars today")).toBe("Price < 10 dollars today");
    expect(stripHtmlToText('<div title="x > y">hello</div>')).toBe("hello");
    expect(
      stripHtmlToText("<svg><g><svg><path/></svg><text>leaked</text></g></svg><p>real</p>")
    ).toBe("real");

    const start = Date.now();
    const manyUnclosedNav = `${"<nav>".repeat(15_000)}<p>keep me</p>`;
    expect(stripHtmlToText(manyUnclosedNav, ["nav"])).toBe("keep me");
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("handles ASCII lowercasing with Turkish İ, unquoted apostrophes, nested rawtext in nav, trailing slash unquoted attrs, regex flags, RSS/Atom shapes, and Substack slug safety", () => {
    // 1. U+0130 ('İ') must not shift offsets between original and lowercased HTML
    expect(
      stripHtmlToText("<p>İstanbul Shop</p><script>const secret = 'hide';</script><p>Vinyl</p>")
    ).toBe("İstanbul Shop Vinyl");

    // 2. Unquoted apostrophes do not open single-quoted attribute spans; quotes only open after '='
    expect(stripHtmlToText("<div title=Bob's><span title='a > b'>Keep</span></div>")).toBe("Keep");

    // 3. Nested rawtext (<script>) and quoted close tags inside <nav> must not prematurely end <nav>
    expect(
      stripHtmlToText(
        `<nav><button data-close="</nav>">Close</button><script>const x = "</nav>";</script>Hidden</nav><p>Visible</p>`,
        ["nav"]
      )
    ).toBe("Visible");

    // 4. Unquoted attribute value retains trailing '/'
    expect(extractHtmlTagAttribute("<a href=https://example.com/>", "href")).toBe(
      "https://example.com/"
    );

    // 5. Global /g or sticky /y excludePathRegex must not alternate/skip matches
    const multiLinksHtml = `
      <a href="/admin/one">Admin 1</a>
      <a href="/admin/two">Admin 2</a>
      <a href="/releases/keep">Keep</a>
    `;
    expect(
      extractLinksFromIndex(multiLinksHtml, "https://zine.example.org/", {
        excludePathRegex: /\/admin\//gi,
      })
    ).toEqual(["https://zine.example.org/releases/keep"]);

    // 6. RSS item.link arrays and Atom XHTML content serialization
    const rssMultiLink = `<?xml version="1.0"?><rss version="2.0"><channel><title>Zine</title>
      <item><title>Multi Link</title><link>https://zine.example.org/a</link><link>https://zine.example.org/b</link></item>
    </channel></rss>`;
    expect(parseFeed(rssMultiLink, "https://zine.example.org/rss.xml").items[0]?.url).toBe(
      "https://zine.example.org/a"
    );

    const atomXhtml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>XHTML Feed</title>
        <entry>
          <id>tag:example.org,2026:1</id>
          <title>Entry</title>
          <link href="https://atom.example.org/1"/>
          <updated>2026-12-01T00:00:00Z</updated>
          <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>XHTML <strong>Body</strong></p></div></content>
        </entry>
      </feed>`;
    const parsedXhtml = parseFeed(atomXhtml, "https://atom.example.org/feed.xml");
    expect(parsedXhtml.items[0]?.contentHtml).toContain("<p>");
    expect(parsedXhtml.items[0]?.contentHtml).toContain("XHTML");

    // 7. extractSubstackPostSlug rejects slugs decoding to '?' or '#'
    expect(extractSubstackPostSlug("https://pub.substack.com/p/good-slug")).toBe("good-slug");
    expect(extractSubstackPostSlug("https://pub.substack.com/p/bad%3Fslug")).toBeNull();
    expect(extractSubstackPostSlug("https://pub.substack.com/p/bad%23slug")).toBeNull();
  });
});
