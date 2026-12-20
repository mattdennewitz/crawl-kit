import { describe, expect, it } from "vitest";
import * as parseExports from "../src/core/parse/index.js";
import {
  discoverFeedsFromHtml,
  extractCleanDomText,
  extractDocumentFromHtml,
  extractJsonLdNodes,
  extractMetaTags,
  extractMicrodataItems,
  extractStructuredData,
  findJsonLdByTypes,
  findStructuredItemsByTypes,
  htmlToMarkdown,
  normalizeSchemaType,
  parseHtmlDocument,
  parseRobotsTxt,
  parseShopifyProductsJson,
  parseSitemapXml,
  parseWooCommerceProductsJson,
} from "../src/core/parse/index.js";

describe("JSON-LD, Microdata, and Meta parsers", () => {
  it("extracts and flattens @graph JSON-LD nodes while tolerating malformed script tags", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{ bad json </script>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "WebSite", "name": "Vinyl Shop" },
              {
                "@type": ["Product", "MusicAlbum"],
                "name": "Deep Chord - Vantage Isle",
                "offers": { "@type": "Offer", "price": "24.00", "priceCurrency": "GBP" }
              }
            ]
          }
        </script>
      </head></html>`;

    const all = extractJsonLdNodes(html, { nestedKeys: ["offers"] });
    expect(all.length).toBeGreaterThanOrEqual(4);

    const products = findJsonLdByTypes(all, /Product|MusicAlbum/i);
    expect(products).toHaveLength(1);
    expect(products[0]?.name).toBe("Deep Chord - Vantage Isle");

    const offers = findJsonLdByTypes(all, ["Offer"]);
    expect(offers).toHaveLength(1);
    expect(offers[0]?.price).toBe("24.00");
  });

  it("extracts nested HTML Microdata items and OpenGraph/meta tags", () => {
    const html = `
      <html><head>
        <title>Test Vinyl &amp; Tapes</title>
        <link rel="canonical" href="/products/tape-1" />
        <meta name="description" content="Limited &amp; numbered cassette." />
        <meta property="og:site_name" content="Sound &amp; Fury" />
        <meta property="og:image" content="https://cdn.example.org/cover.jpg" />
      </head>
      <body>
        <div itemscope itemtype="https://schema.org/Product" itemid="/products/tape-1">
          <span itemprop="name">Tape One</span>
          <a itemprop="url" href="/products/tape-1">Permalink</a>
          <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
            <meta itemprop="priceCurrency" content="EUR" />
            <span itemprop="price">15.50</span>
            <link itemprop="availability" href="https://schema.org/InStock" />
          </div>
        </div>
      </body></html>`;

    const meta = extractMetaTags(html, "https://store.example.org/item");
    expect(meta.title).toBe("Test Vinyl & Tapes");
    expect(meta.description).toBe("Limited & numbered cassette.");
    expect(meta.canonicalUrl).toBe("https://store.example.org/products/tape-1");
    expect(meta.og.site_name).toEqual(["Sound & Fury"]);

    const items = extractMicrodataItems(html, "https://store.example.org");
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toEqual(["https://schema.org/Product"]);
    expect(items[0]?.id).toBe("https://store.example.org/products/tape-1");
    expect(items[0]?.properties.name).toEqual(["Tape One"]);
    expect(items[0]?.properties.url).toEqual(["https://store.example.org/products/tape-1"]);

    const nestedOffer = items[0]?.properties.offers?.[0];
    expect(typeof nestedOffer).toBe("object");
    if (nestedOffer && typeof nestedOffer === "object") {
      expect(nestedOffer.type).toEqual(["https://schema.org/Offer"]);
      expect(nestedOffer.properties.priceCurrency).toEqual(["EUR"]);
      expect(nestedOffer.properties.price).toEqual(["15.50"]);
      expect(nestedOffer.properties.availability).toEqual(["https://schema.org/InStock"]);
    }
  });

  it("repairs unescaped control characters inside JSON-LD strings across HTML, DomDocument, and structured data paths", () => {
    const rawDescription = "Line 1\nLine 2\r\nTabbed\tvalue\fForm\u000bVertical\u0000Null\bBack";
    const jsonWithControlChars = `{\n  "@context": "https://schema.org",\n  "@type": "Product",\n  "name": "Tape Deck",\n  "description": "${rawDescription}"\n}`;
    const html = `<html><head><script type="application/ld+json">${jsonWithControlChars}</script></head></html>`;

    const fromHtml = extractJsonLdNodes(html);
    expect(fromHtml).toHaveLength(1);
    expect(fromHtml[0]?.name).toBe("Tape Deck");
    expect(fromHtml[0]?.description).toBe(rawDescription);

    const fromDoc = extractJsonLdNodes(parseHtmlDocument(html));
    expect(fromDoc).toHaveLength(1);
    expect(fromDoc[0]?.description).toBe(rawDescription);

    const structured = extractStructuredData(html);
    expect(structured.jsonldByType.Product).toHaveLength(1);
    expect(structured.jsonldByType.Product?.[0]?.description).toBe(rawDescription);
    expect(structured.errors).toEqual([]);

    const matched = findStructuredItemsByTypes(structured, ["Product"]);
    expect(matched).toHaveLength(1);
    expect(matched[0]?.source).toBe("jsonld");
    expect(matched[0]?.item.description).toBe(rawDescription);
  });

  it("handles backslash, quote, already-escaped newline, and CDATA/comment wrappers when repairing JSON-LD strings", () => {
    const html = `<html><head>
      <script type="application/ld+json">/* <![CDATA[ */ {
        "@context": "https://schema.org",
        "@type": "Product",
        "quoted": "Say \\"hi\\"\nnow",
        "trailingBackslash": "path\\\\"\n,
        "danglingBackslash": "foo\\\nbar",
        "mixedEscapes": "already\\nescaped\nand raw"
      } /* ]]> */</script>
    </head></html>`;

    const nodes = extractJsonLdNodes(html);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.quoted).toBe('Say "hi"\nnow');
    expect(nodes[0]?.trailingBackslash).toBe("path\\");
    expect(nodes[0]?.danglingBackslash).toBe("foo\\\nbar");
    expect(nodes[0]?.mixedEscapes).toBe("already\nescaped\nand raw");
  });

  it("merges valid and repaired JSON-LD scripts without duplication and skips genuinely malformed JSON", () => {
    const html = `<html><head>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Valid LP"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"MusicAlbum","name":"Raw\nNewline LP"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Unclosed\nObject"</script>
    </head></html>`;

    const structured = extractStructuredData(html);
    expect(structured.jsonldByType.Product).toHaveLength(1);
    expect(structured.jsonldByType.Product?.[0]?.name).toBe("Valid LP");
    expect(structured.jsonldByType.MusicAlbum).toHaveLength(1);
    expect(structured.jsonldByType.MusicAlbum?.[0]?.name).toBe("Raw\nNewline LP");
    expect(structured.jsonld.filter((n) => n.name === "Valid LP")).toHaveLength(1);
    expect(structured.jsonld.filter((n) => n.name === "Raw\nNewline LP")).toHaveLength(1);
  });

  it("round-trips all 32 ASCII control characters, bare CR, repeated CRLF, and control chars in object keys", () => {
    const allControlChars = Array.from({ length: 0x20 }, (_, code) =>
      String.fromCharCode(code)
    ).join("");
    const html = `<html><head><script type="application/ld+json">{
      "@context": "https://schema.org",
      "@type": "Product",
      "all": "prefix${allControlChars}suffix",
      "bareCr": "a\rb\r\n\r\nc",
      "multi\nkey": "val\t1"
    }</script></head></html>`;

    const nodes = extractJsonLdNodes(html);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.all).toBe(`prefix${allControlChars}suffix`);
    expect(nodes[0]?.bareCr).toBe("a\rb\r\n\r\nc");
    expect(nodes[0]?.["multi\nkey"]).toBe("val\t1");

    const structured = extractStructuredData(html);
    expect(structured.jsonldByType.Product?.[0]?.all).toBe(`prefix${allControlChars}suffix`);
    expect(structured.errors).toEqual([]);
  });

  it("preserves backslash, quote parity, and Unicode edge cases around raw control characters", () => {
    const html = `<html><head><script type="application/ld+json">{
      "@context": "https://schema.org",
      "@type": "Product",
      "doubleBackslashBeforeLf": "path\\\\\nnext",
      "danglingBeforeCrlf": "foo\\\r\nbar",
      "danglingBeforeTab": "a\\\tb",
      "danglingBeforeNul": "a\\\u0000b",
      "danglingBeforeClosingQuote": "end\\\n",
      "unicodeAndDel": "DEL:\u007f LS:\u2028 PS:\u2029 quote:\\u0022hi\\u0022\nemoji:🎵"
    }</script></head></html>`;

    const nodes = extractJsonLdNodes(html);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.doubleBackslashBeforeLf).toBe("path\\\nnext");
    expect(nodes[0]?.danglingBeforeCrlf).toBe("foo\\\r\nbar");
    expect(nodes[0]?.danglingBeforeTab).toBe("a\\\tb");
    expect(nodes[0]?.danglingBeforeNul).toBe("a\\\u0000b");
    expect(nodes[0]?.danglingBeforeClosingQuote).toBe("end\\\n");
    expect(nodes[0]?.unicodeAndDel).toBe('DEL:\u007f LS:\u2028 PS:\u2029 quote:"hi"\nemoji:🎵');
  });

  it("enforces quote-structure invariance and safely ignores non-object or invalid repaired JSON", () => {
    const unescapedQuoteHtml =
      '<html><head><script type="application/ld+json">{"@type":"Product","name":"12" Vinyl","description":"a\nb"}</script></head></html>';
    expect(extractJsonLdNodes(unescapedQuoteHtml)).toEqual([]);

    const trailingCommaHtml =
      '<html><head><script type="application/ld+json">{"@type":"Product","name":"Trailing",}</script></head></html>';
    expect(extractJsonLdNodes(trailingCommaHtml)).toEqual([]);

    const primitiveHtml =
      '<html><head><script type="application/ld+json">"hello\nworld"</script></head></html>';
    expect(extractJsonLdNodes(primitiveHtml)).toEqual([]);

    const nullHtml = '<html><head><script type="application/ld+json">null</script></head></html>';
    expect(extractJsonLdNodes(nullHtml)).toEqual([]);
    const nullStructured = extractStructuredData(nullHtml);
    expect(nullStructured.jsonld).toEqual([]);
    expect(
      nullStructured.errors.some(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          (e as { message?: unknown }).message === "Could not parse JSON-LD"
      )
    ).toBe(true);
  });

  it("prunes only recovered JSON-LD parse errors while preserving unrecovered and non-parse errors", () => {
    const html = `<html><head>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Raw\nRecovered"}</script>
      <script type="application/ld+json">/* <![CDATA[ */ {"@context":"https://schema.org","@type":"Product","name":"CDATA\nRecovered"} /* ]]> */</script>
      <script type="application/ld+json">{"@type":"Product","name":"Broken\nBrace"</script>
      <script type="application/ld+json">{"@context":"https://schema.org","name":"NoType"}</script>
    </head></html>`;

    const structured = extractStructuredData(html);
    expect(structured.jsonldByType.Product?.map((n) => n.name)).toEqual([
      "Raw\nRecovered",
      "CDATA\nRecovered",
    ]);

    const messages = structured.errors.map((e) => (e as { message?: string }).message).sort();
    expect(messages).toEqual(["Could not parse JSON-LD", "JSON-LD object missing @type attribute"]);
    const parseError = structured.errors.find(
      (e) => (e as { message?: string }).message === "Could not parse JSON-LD"
    ) as { source?: string } | undefined;
    expect(parseError?.source).toContain("Broken\nBrace");
  });

  it("recovers nested @graph, hasVariant, and mainEntity nodes containing multi-paragraph CRLF descriptions", () => {
    const html = `<html><head><script type="application/ld+json">{
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "mainEntity": {
            "@type": "ProductGroup",
            "name": "Box Set",
            "description": "Line one\r\n\r\nLine two",
            "hasVariant": [
              {
                "@type": "Product",
                "name": "Deluxe Edition",
                "description": "Includes booklet\r\n\r\nNumbered copy"
              }
            ]
          }
        }
      ]
    }</script></head></html>`;

    const structured = extractStructuredData(html);
    expect(structured.errors).toEqual([]);
    expect(structured.jsonldByType.WebPage).toHaveLength(1);
    expect(structured.jsonldByType.ProductGroup?.[0]?.description).toBe("Line one\r\n\r\nLine two");
    expect(structured.jsonldByType.Product?.[0]?.description).toBe(
      "Includes booklet\r\n\r\nNumbered copy"
    );
  });

  it("keeps parseJsonLdScriptBody internal to the parse module", () => {
    expect("parseJsonLdScriptBody" in parseExports).toBe(false);
  });
});

describe("Robots, Sitemap, Shopify, and Document extractors", () => {
  it("parses robots.txt sitemaps and wildcard crawl delay", () => {
    const robots = `
      User-agent: Googlebot
      Crawl-delay: 1

      User-agent: *
      Crawl-delay: 2.5
      Disallow: /cart

      Sitemap: /sitemap.xml
      Sitemap: https://cdn.example.org/sitemap_products.xml # trailing comment
    `;
    const parsed = parseRobotsTxt(robots, "https://store.example.org/robots.txt");
    expect(parsed.sitemaps).toEqual([
      "https://store.example.org/sitemap.xml",
      "https://cdn.example.org/sitemap_products.xml",
    ]);
    expect(parsed.crawlDelayMs).toBe(2500);
  });

  it("parses both sitemapindex and urlset XML", () => {
    const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
      <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <sitemap>
          <loc>https://store.example.org/sitemap_products_1.xml</loc>
          <lastmod>2026-12-10T12:00:00Z</lastmod>
        </sitemap>
      </sitemapindex>`;
    const index = parseSitemapXml(indexXml, "https://store.example.org/sitemap.xml");
    expect(index.kind).toBe("index");
    if (index.kind === "index") {
      expect(index.sitemaps).toEqual([
        {
          url: "https://store.example.org/sitemap_products_1.xml",
          lastmod: "2026-12-10T12:00:00Z",
        },
      ]);
    }

    const urlsetXml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url>
          <loc>/products/dub-plate-01</loc>
          <lastmod>2026-12-12</lastmod>
          <changefreq>daily</changefreq>
          <priority>0.8</priority>
        </url>
      </urlset>`;
    const urlset = parseSitemapXml(urlsetXml, "https://store.example.org/sitemap_products_1.xml");
    expect(urlset.kind).toBe("urlset");
    if (urlset.kind === "urlset") {
      expect(urlset.urls).toEqual([
        {
          url: "https://store.example.org/products/dub-plate-01",
          lastmod: "2026-12-12",
          changefreq: "daily",
          priority: 0.8,
        },
      ]);
    }
  });

  it("normalizes Shopify /products.json payloads", () => {
    const products = parseShopifyProductsJson(
      {
        products: [
          {
            id: 42,
            handle: "basic-channel-bcd",
            title: "Basic Channel &amp; Rhythm",
            vendor: "Hardwax",
            product_type: "2xLP",
            body_html: "<p>Classic Berlin dub techno.</p>",
            tags: "dub, techno, vinyl",
            updated_at: "2026-12-15T10:00:00Z",
            images: [{ src: "https://cdn.shopify.com/bcd.jpg" }],
            variants: [{ id: 101, title: '2x12"', sku: "BCD-01", price: "29.00", available: true }],
          },
        ],
      },
      "https://example-vinyl.myshopify.com/products.json"
    );

    expect(products).toHaveLength(1);
    expect(products[0]?.url).toBe("https://example-vinyl.myshopify.com/products/basic-channel-bcd");
    expect(products[0]?.title).toBe("Basic Channel & Rhythm");
    expect(products[0]?.tags).toEqual(["dub", "techno", "vinyl"]);
    expect(products[0]?.variants[0]?.available).toBe(true);
  });

  it("extracts readable markdown with optional injected extractLinks hook", () => {
    const html = `
      <html><head><title>Review</title></head>
      <body><article>
        <h1>Glacial Sound</h1>
        <p>${"Deep bass weight and tape hiss across four sides. ".repeat(8)}</p>
        <a href="https://shop.example.org/buy">Buy LP</a>
      </article></body></html>`;

    const plain = extractDocumentFromHtml(html, "https://zine.example.org/post");
    expect(plain.links).toEqual([]);
    expect(plain.markdown).toContain("Deep bass weight");

    const withHook = extractDocumentFromHtml(html, "https://zine.example.org/post", {
      extractLinks: (doc) =>
        Array.from(doc.querySelectorAll("a[href]")).map((el) => el.getAttribute("href") ?? ""),
    });
    expect(withHook.links).toEqual(["https://shop.example.org/buy"]);
  });

  it("extracts structured data via web-auto-extractor, deduplicates multi-type JSON-LD, merges charset=utf-8 scripts, and finds RDFa/Microdata", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": ["Product", "MusicAlbum"],
            "name": "Vantage Isle",
            "hasVariant": { "@type": "ProductModel", "sku": "VI-01" }
          }
        </script>
        <script type="application/ld+json; charset=utf-8">
          /* <![CDATA[ */
          {
            "@context": "https://schema.org/",
            "@type": "https://schema.org/MusicRelease",
            "name": "Vantage Isle LP"
          }
          /* ]]> */
        </script>
      </head>
      <body itemscope itemtype="https://schema.org/WebPage">
        <div itemscope itemtype="https://schema.org/Product">
          <span itemprop="name">Microdata Tape</span>
        </div>
        <div vocab="https://schema.org/" typeof="MusicRecording">
          <span property="name">RDFa Track</span>
        </div>
      </body></html>`;

    expect(normalizeSchemaType("https://schema.org/Product")).toBe("Product");
    expect(normalizeSchemaType("http://schema.org/Offer")).toBe("Offer");
    expect(normalizeSchemaType("schema:MusicAlbum")).toBe("MusicAlbum");

    const structured = extractStructuredData(html);
    expect(structured.jsonldByType.Product).toHaveLength(1);
    expect(structured.jsonldByType.MusicAlbum).toHaveLength(1);
    expect(structured.jsonldByType.Product?.[0]).toBe(structured.jsonldByType.MusicAlbum?.[0]);
    expect(structured.jsonld.filter((n) => n.name === "Vantage Isle")).toHaveLength(1);
    expect(structured.jsonldByType.ProductModel?.[0]?.sku).toBe("VI-01");
    expect(structured.jsonldByType.MusicRelease?.[0]?.name).toBe("Vantage Isle LP");
    expect(structured.microdata.Product).toHaveLength(1);
    expect(structured.rdfa.MusicRecording).toHaveLength(1);

    // Stateful global RegExp must not skip alternating matches
    const statefulRe = /Product|MusicRelease|MusicRecording/g;
    const matched = findStructuredItemsByTypes(structured, statefulRe);
    expect(matched.some((m) => m.source === "jsonld" && m.type === "Product")).toBe(true);
    expect(matched.some((m) => m.source === "jsonld" && m.type === "MusicRelease")).toBe(true);
    expect(matched.some((m) => m.source === "microdata" && m.type === "Product")).toBe(true);
    expect(matched.some((m) => m.source === "rdfa" && m.type === "MusicRecording")).toBe(true);

    const ldNodes = extractJsonLdNodes(html);
    expect(findJsonLdByTypes(ldNodes, /MusicRelease/g)).toHaveLength(1);
    expect(findJsonLdByTypes(ldNodes, ["MusicRelease"])).toHaveLength(1);
  });

  it("handles Microdata itemref, nested WebPage->Product, data-src images, documentTitle, and Object.prototype keys safely", () => {
    const html = `
      <html><head>
        <title>Raw &amp; Document Title</title>
        <link rel="CANONICAL" href="https://store.example.org/p/1" />
        <link rel="alternate canonical" href="javascript:alert(1)" />
        <meta property="og:title" content="OG Title" />
        <meta name="constructor" content="safe" />
        <meta name="toString" content="safe-str" />
        <meta name="__proto__" content="polluted" />
      </head>
      <body itemscope itemtype="https://schema.org/WebPage">
        <div itemscope itemtype="https://schema.org/Product" itemref="ext-price ext-img">
          <span itemprop="name">Ref Vinyl</span>
          <span itemprop="constructor">ignored</span>
          <span itemprop="toString">prop-str</span>
        </div>
        <div id="ext-price"><span itemprop="price">25.00</span></div>
        <img id="ext-img" itemprop="image" src="data:image/gif;base64,R0lGODlhAQAB" data-src="//cdn.example.org/cover.jpg" />
      </body></html>`;

    const meta = extractMetaTags(html, "https://store.example.org/p/1");
    expect(meta.title).toBe("OG Title");
    expect(meta.documentTitle).toBe("Raw & Document Title");
    expect(meta.canonicalUrl).toBe("https://store.example.org/p/1");
    expect(meta.meta.tostring).toEqual(["safe-str"]);
    expect(meta.meta.toString).toBeUndefined();
    expect(meta.meta.constructor).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const items = extractMicrodataItems(html, "https://store.example.org/p/1");
    expect(items.some((i) => i.type.includes("https://schema.org/WebPage"))).toBe(true);
    const product = items.find((i) => i.type.includes("https://schema.org/Product"));
    expect(product).toBeDefined();
    expect(product?.properties.name).toEqual(["Ref Vinyl"]);
    expect(product?.properties.price).toEqual(["25.00"]);
    expect(product?.properties.image).toEqual(["https://cdn.example.org/cover.jpg"]);
    expect(product?.properties.toString).toEqual(["prop-str"]);

    const structured = extractStructuredData(html);
    expect(structured.metatags).toBeDefined();
  });

  it("parses namespaced and empty sitemaps while rejecting non-HTTP(S) URLs", () => {
    const nsUrlset = `<?xml version="1.0" encoding="UTF-8"?>
      <sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
        <sm:url><sm:loc>https://store.example.org/p/1</sm:loc></sm:url>
        <sm:url><sm:loc>javascript:alert(1)</sm:loc></sm:url>
      </sm:urlset>`;
    const parsedNs = parseSitemapXml(nsUrlset, "https://store.example.org/sitemap.xml");
    expect(parsedNs).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/p/1",
          lastmod: null,
          changefreq: null,
          priority: null,
        },
      ],
    });

    expect(parseSitemapXml("<urlset/>", "https://store.example.org/sitemap.xml")).toEqual({
      kind: "urlset",
      urls: [],
    });
    expect(parseSitemapXml("<sitemapindex/>", "https://store.example.org/sitemap.xml")).toEqual({
      kind: "index",
      sitemaps: [],
    });

    const robots = parseRobotsTxt(
      "Sitemap: javascript:evil()\nSitemap: https://store.example.org/sitemap.xml\n",
      "https://store.example.org/robots.txt"
    );
    expect(robots.sitemaps).toEqual(["https://store.example.org/sitemap.xml"]);
  });

  it("preserves Shopify available: null, extracts options/variant fields, and normalizes protocol-relative images", () => {
    const products = parseShopifyProductsJson(
      {
        products: [
          {
            id: 99,
            handle: "dub-plate",
            title: "Dub Plate",
            options: [{ name: "Format" }, { name: "Color" }],
            images: [
              { src: "//cdn.shopify.com/s/files/dub.jpg" },
              { src: "/assets/alt.jpg" },
              { src: "javascript:alert(1)" },
            ],
            variants: [
              {
                id: 501,
                title: "12-inch / Black",
                price: "18.00",
                option1: "12-inch",
                option2: "Black",
                barcode: "1234567890123",
                requires_shipping: true,
              },
            ],
          },
        ],
      },
      "https://shop.example.org"
    );

    expect(products[0]?.options).toEqual(["Format", "Color"]);
    expect(products[0]?.images).toEqual([
      "https://cdn.shopify.com/s/files/dub.jpg",
      "https://shop.example.org/assets/alt.jpg",
    ]);
    expect(products[0]?.variants[0]).toEqual({
      id: 501,
      title: "12-inch / Black",
      sku: null,
      price: "18.00",
      compareAtPrice: null,
      available: null,
      option1: "12-inch",
      option2: "Black",
      option3: null,
      barcode: "1234567890123",
      requiresShipping: true,
    });
  });

  it("rejects oEmbed and wp-json links in discoverFeedsFromHtml", () => {
    const html = `
      <html><head>
        <link rel="alternate" type="application/json+oembed" href="https://blog.example.org/wp-json/oembed/1.0/embed?url=x" />
        <link rel="alternate" type="application/json" href="https://blog.example.org/wp-json/wp/v2/posts/1" />
        <link rel="alternate" type="application/feed+json" href="/feed.json" title="JSON Feed" />
        <link rel="alternate" type="application/rss+xml" href="javascript:alert(1)" />
      </head></html>`;
    const feeds = discoverFeedsFromHtml(html, "https://blog.example.org/");
    expect(feeds).toEqual([
      { url: "https://blog.example.org/feed.json", type: "json", title: "JSON Feed" },
    ]);
  });

  it("handles cyclic Microdata itemref without stack overflow and preserves Microdata in structured-data fallback", () => {
    const cyclicHtml = `
      <html><body>
        <div id="a" itemscope itemtype="https://schema.org/Product" itemref="b a">
          <span itemprop="name">Item A</span>
        </div>
        <div id="b" itemscope itemtype="https://schema.org/Product" itemprop="isRelatedTo" itemref="a">
          <span itemprop="name">Item B</span>
        </div>
        <div id="shared-offer" itemscope itemtype="https://schema.org/Offer" itemprop="offers">
          <span itemprop="price">19.99</span>
        </div>
        <div itemscope itemtype="https://schema.org/Product" itemref="shared-offer">
          <span itemprop="name">Product 1</span>
        </div>
        <div itemscope itemtype="https://schema.org/Product" itemref="shared-offer">
          <span itemprop="name">Product 2</span>
        </div>
      </body></html>`;

    const items = extractMicrodataItems(cyclicHtml);
    expect(items.length).toBeGreaterThanOrEqual(3);
    const p1 = items.find((i) => i.properties.name?.[0] === "Product 1");
    const p2 = items.find((i) => i.properties.name?.[0] === "Product 2");
    expect(p1?.properties.offers).toHaveLength(1);
    expect(p2?.properties.offers).toHaveLength(1);

    // Prototype-key crash in @marbec/web-auto-extractor still preserves Microdata via fallback
    const protoCrashHtml = `
      <html><head>
        <meta name="constructor" content="boom" />
      </head><body>
        <div itemscope itemtype="https://schema.org/Product">
          <span itemprop="name">Fallback Vinyl</span>
          <span itemprop="constructor">ignored</span>
          <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
            <span itemprop="price">24.00</span>
          </div>
        </div>
      </body></html>`;
    const doc = parseHtmlDocument(protoCrashHtml);
    const structured = extractStructuredData(protoCrashHtml, { doc });
    expect(structured.microdata.Product).toHaveLength(1);
    expect(structured.microdata.Product?.[0]?.name).toBe("Fallback Vinyl");
  });

  it("handles nested image:loc, CDATA, comments in parseSitemapXml, empty Shopify prices, and stray closing div in htmlToMarkdown", () => {
    const shopifySitemap = `<?xml version="1.0" encoding="UTF-8"?>
      <!-- <url><loc>https://store.example.org/commented-out</loc></url> -->
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
        <url>
          <loc><![CDATA[https://store.example.org/products/dub?a=1&b=2]]></loc>
          <lastmod>2026-12-15</lastmod>
          <image:image>
            <image:loc>https://cdn.shopify.com/should-not-overwrite-loc.jpg</image:loc>
          </image:image>
        </url>
        <url>
          <loc>https://store.example.org/products/amp?x=1&amp;y=2</loc>
          <priority>0.7</priority>
        </url>
      </urlset>`;

    const parsed = parseSitemapXml(shopifySitemap, "https://store.example.org/sitemap.xml");
    expect(parsed).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/products/dub?a=1&b=2",
          lastmod: "2026-12-15",
          changefreq: null,
          priority: null,
        },
        {
          url: "https://store.example.org/products/amp?x=1&y=2",
          lastmod: null,
          changefreq: null,
          priority: 0.7,
        },
      ],
    });

    const shopifyProducts = parseShopifyProductsJson(
      {
        products: [
          {
            id: 1,
            handle: "blank-prices",
            title: "Blank Prices",
            variants: [{ id: 10, price: "", compare_at_price: "   " }],
          },
        ],
      },
      "https://store.example.org"
    );
    expect(shopifyProducts[0]?.variants[0]?.price).toBeNull();
    expect(shopifyProducts[0]?.variants[0]?.compareAtPrice).toBeNull();

    expect(htmlToMarkdown("<p>Before</p></div><p>After</p>")).toBe("Before\n\nAfter");
    expect(htmlToMarkdown('<div id="root">Inner</div><p>Outside</p>')).toBe("InnerOutside");
  });

  it("handles parseSitemapXml namespace prefixes, unclosed child tags, strict priority, DOCTYPE internal subsets, and Microdata diamond DAG cap", () => {
    const trickySitemap = `<?xml version="1.0"?>
      <!DOCTYPE urlset [ <!-- > --> <!ENTITY a "b"> ]>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:other="http://other.example">
        <url>
          <loc>https://store.example.org/real-1</loc>
          <other:loc>https://evil.example.org/overwrite</other:loc>
          <priority>0.5abc</priority>
          <extra>unclosed child
        </url>
        <url>
          <loc>https://store.example.org/real-2</loc>
          <priority>0.8</priority>
        </url>
      </urlset>`;

    expect(parseSitemapXml(trickySitemap, "https://store.example.org/sitemap.xml")).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/real-1",
          lastmod: null,
          changefreq: null,
          priority: null,
        },
        {
          url: "https://store.example.org/real-2",
          lastmod: null,
          changefreq: null,
          priority: 0.8,
        },
      ],
    });

    const prefixedSitemap = `<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:url><sm:loc>https://store.example.org/prefixed</sm:loc></sm:url></sm:urlset>`;
    expect(parseSitemapXml(prefixedSitemap, "https://store.example.org/sitemap.xml")).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/prefixed",
          lastmod: null,
          changefreq: null,
          priority: null,
        },
      ],
    });

    // Linear JSON-LD extraction on raw HTML handles charset params, comments, CDATA, and '>' in attributes
    const ldHtml = `<html><head>
      <!-- <script type="application/ld+json">{"@type":"Product","name":"Commented"}</script> -->
      <script data-x="a > b" type="application/ld+json; charset=utf-8">/* <![CDATA[ */ {"@type":"Product","name":"Linear LP"} /* ]]> */</script>
    </head></html>`;
    const ldNodes = extractJsonLdNodes(ldHtml);
    expect(ldNodes).toHaveLength(1);
    expect(ldNodes[0]?.name).toBe("Linear LP");

    // Diamond itemref DAG terminates rapidly under scope budget
    const levels = 18;
    const diamondParts: string[] = [];
    for (let i = 0; i < levels; i++) {
      const next = i + 1;
      const refs = next < levels ? ` itemref="n${next}a n${next}b"` : "";
      if (i === 0) {
        diamondParts.push(
          `<div id="n0" itemscope itemtype="https://schema.org/Thing"${refs}></div>`
        );
      } else {
        diamondParts.push(
          `<div id="n${i}a" itemprop="hasPart" itemscope itemtype="https://schema.org/Thing"${refs}></div>`,
          `<div id="n${i}b" itemprop="hasPart" itemscope itemtype="https://schema.org/Thing"${refs}></div>`
        );
      }
    }
    const start = Date.now();
    const diamondItems = extractMicrodataItems(
      `<html><body>${diamondParts.join("")}</body></html>`
    );
    expect(diamondItems.length).toBeGreaterThanOrEqual(1);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("handles İ offset safety, spoofed script attributes, RDFa dedup, single-pass XML entities, empty robots User-agent blocks, DOCTYPE PI, and itemref DOM-earlier scopes", () => {
    // 1. JSON-LD scanner: Turkish İ before script, attribute-spoofed <!-- / <script>, and //--> comment close
    const jsonLdTricky = `<html><body>
      <p>İstanbul Records</p>
      <div data-hint="<!--">ok</div>
      <input value="<script type='application/ld+json'>{&quot;@type&quot;:&quot;Product&quot;,&quot;name&quot;:&quot;Fake&quot;}</script>">
      <script type="application/ld+json"><!-- {"@type":"Product","name":"Real Synth"} //--></script>
    </body></html>`;
    const ldNodes = extractJsonLdNodes(jsonLdTricky);
    expect(ldNodes).toHaveLength(1);
    expect(ldNodes[0]?.name).toBe("Real Synth");

    // 2. findStructuredItemsByTypes deduplicates multi-type RDFa items
    const rdfaMultiType = `<html><body>
      <div vocab="https://schema.org/" typeof="Product Book">
        <span property="name">Synth Manual</span>
      </div>
    </body></html>`;
    const structured = extractStructuredData(rdfaMultiType);
    const matched = findStructuredItemsByTypes(structured, ["Product", "Book"]);
    expect(matched).toHaveLength(1);
    expect(JSON.stringify(matched[0]?.item.name)).toContain("Synth Manual");

    // 3. Single-pass entity decoding in parseSitemapXml (&amp;amp; -> &amp;, not &)
    const entitySitemap =
      "<urlset><url><loc>https://store.example.org/search?q=a&amp;amp;b</loc></url></urlset>";
    expect(parseSitemapXml(entitySitemap, "https://store.example.org/sitemap.xml")).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/search?q=a&amp;b",
          lastmod: null,
          changefreq: null,
          priority: null,
        },
      ],
    });

    // 4. Empty User-agent block followed by blank line must reset activeAgents
    const robots = ["User-agent: *", "", "User-agent: SpecialBot", "Crawl-delay: 5"].join("\n");
    const parsedRobots = parseRobotsTxt(robots, "https://store.example.org");
    expect(parsedRobots.crawlDelayMs).toBeNull();

    // 5. DOCTYPE internal subset containing PI with ']' must not prematurely terminate DOCTYPE
    const doctypePiSitemap = `<?xml version="1.0"?>
      <!DOCTYPE urlset [ <?pi ] ?> ]>
      <urlset><url><loc>https://store.example.org/after-pi</loc></url></urlset>`;
    expect(parseSitemapXml(doctypePiSitemap, "https://store.example.org/sitemap.xml")).toEqual({
      kind: "urlset",
      urls: [
        {
          url: "https://store.example.org/after-pi",
          lastmod: null,
          changefreq: null,
          priority: null,
        },
      ],
    });

    // 6. DOM-earlier [itemscope][itemprop] referenced via itemref must not be duplicated at top level
    const itemrefEarlyHtml = `<html><body>
      <div id="early-part" itemprop="hasPart" itemscope itemtype="https://schema.org/MusicRecording">
        <span itemprop="name">Track 1</span>
      </div>
      <div itemscope itemtype="https://schema.org/MusicAlbum" itemref="early-part">
        <span itemprop="name">Album X</span>
      </div>
    </body></html>`;
    const microItems = extractMicrodataItems(itemrefEarlyHtml);
    expect(microItems).toHaveLength(1);
    expect(microItems[0]?.type).toEqual(["https://schema.org/MusicAlbum"]);
    expect(microItems[0]?.properties.name).toEqual(["Album X"]);
  });

  it("recovers malformed ShopLightspeed microdata, empty microdata with [itemscope], and [itemref] in extractStructuredData", () => {
    const shopLightspeedHtml = `<!doctype html>
    <html>
      <head><title>Make Noise Optomix</title></head>
      <body>
        <div itemscope itemtype="https://schema.org/Product">
          <meta itemprop="name" content="Make Noise Optomix" />
          <meta itemprop="sku" content="P-1163" />
          <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
            <meta itemprop="priceCurrency" content="USD" />
            <meta itemprop="price" content="215.00" />
            <meta itemprop="itemCondition" itemtype="https://schema.org/OfferItemCondition" content="https://schema.org/NewCondition"/>
            <meta itemprop="availability" content="https://schema.org/OutOfStock"/>
            <meta itemprop="url" content="https://www.controlvoltage.net/make-noise-optomix.html" />
          </div>
        </div>
      </body>
    </html>`;

    const structured = extractStructuredData(shopLightspeedHtml);
    expect(structured.microdata.Product).toHaveLength(1);
    const product = structured.microdata.Product?.[0];
    expect(product?.name).toBe("Make Noise Optomix");
    expect(product?.sku).toBe("P-1163");
    const offer = product?.offers as Record<string, unknown>;
    expect(offer).toMatchObject({
      "@type": "Offer",
      priceCurrency: "USD",
      price: "215.00",
      itemCondition: "https://schema.org/NewCondition",
      availability: "https://schema.org/OutOfStock",
      url: "https://www.controlvoltage.net/make-noise-optomix.html",
    });

    // Empty microdata from WebAutoExtractor (untyped itemscope) still recovered via DOM fallback
    const untypedScopeHtml = `<html><body><div itemscope><span itemprop="name">Untyped Item</span></div></body></html>`;
    const untyped = extractStructuredData(untypedScopeHtml);
    expect(untyped.microdata.unknown?.[0]?.name).toBe("Untyped Item");

    // itemref properties are recovered even when WebAutoExtractor does not throw
    const itemrefHtml = `<html><body>
      <div id="ext-price"><span itemprop="price">199.00</span></div>
      <div itemscope itemtype="https://schema.org/Product" itemref="ext-price">
        <span itemprop="name">Ref Synth</span>
      </div>
    </body></html>`;
    const withRef = extractStructuredData(itemrefHtml);
    expect(withRef.microdata.Product?.[0]?.price).toBe("199.00");

    // Void [itemscope] recovery replaces corrupted buckets without leaving ghost keys
    const voidScopeHtml = `<html><body>
      <div itemscope itemtype="https://schema.org/Product">
        <meta itemprop="name" content="Void Scope Synth" />
        <meta itemprop="itemCondition" itemscope itemtype="https://schema.org/OfferItemCondition" content="https://schema.org/NewCondition" />
        <span itemprop="sku">VS-01</span>
      </div>
    </body></html>`;
    const voidRecovered = extractStructuredData(voidScopeHtml);
    expect(voidRecovered.microdata.Product?.[0]?.sku).toBe("VS-01");
    expect(voidRecovered.microdata.OfferItemCondition).toBeUndefined();
  });

  it("parses WooCommerce Store API JSON and enriches Shopify variants with optional inventoryPolicy and featuredImage", () => {
    const wooProducts = parseWooCommerceProductsJson(
      [
        null,
        {
          id: 401,
          name: "Make Noise Maths &amp; Patch Cable",
          slug: "make-noise-maths",
          type: "variable",
          permalink: "https://shop.example.org/product/make-noise-maths/",
          sku: "MN-MATHS",
          short_description: "<p>Dual function generator</p>",
          description: "<p>Full description</p>",
          on_sale: true,
          prices: {
            price: "27900",
            regular_price: "29900",
            sale_price: "27900",
            price_range: { min_amount: "27900", max_amount: "31900" },
            currency_code: "usd",
            currency_minor_unit: 2,
          },
          is_in_stock: true,
          is_on_backorder: false,
          is_purchasable: true,
          images: [
            { src: "//cdn.example.org/maths-1.jpg" },
            { src: "https://cdn.example.org/maths-2.jpg" },
          ],
          categories: [{ id: 10, name: "Eurorack &amp; Modular", slug: "eurorack" }],
          brands: [{ id: 20, name: "Make Noise", slug: "make-noise" }],
          tags: [{ id: 30, name: "Analog", slug: "analog" }],
          variations: [
            { id: 402, attributes: [{ name: "Panel", value: "Black &amp; Gold" }] },
            { id: 403, attributes: [{ name: "Panel", value: "Silver" }] },
          ],
        },
        {
          id: 404,
          name: "JPY Synth",
          slug: "jpy-synth",
          permalink: "http:bad-permalink",
          prices: {
            price: "45000",
            currency_code: "JPY",
            currency_minor_unit: 0,
          },
          is_in_stock: false,
          is_on_backorder: true,
          is_purchasable: true,
        },
        {
          id: 405,
          name: "Low Cent Item",
          slug: "low-cent",
          prices: { price: "5", currency_code: "EUR", currency_minor_unit: "2" },
          images: [
            "/wp-content/uploads/low.jpg",
            { src: "javascript:alert(1)" },
            { src: "https://cdn.example.org/low.jpg" },
          ],
        },
      ],
      "https://shop.example.org/wp-json/wc/store/v1/products"
    );

    expect(wooProducts).toHaveLength(3);
    expect(wooProducts[0]).toEqual({
      id: 401,
      slug: "make-noise-maths",
      url: "https://shop.example.org/product/make-noise-maths/",
      name: "Make Noise Maths & Patch Cable",
      type: "variable",
      sku: "MN-MATHS",
      shortDescriptionHtml: "<p>Dual function generator</p>",
      descriptionHtml: "<p>Full description</p>",
      price: "279.00",
      regularPrice: "299.00",
      salePrice: "279.00",
      priceMinorUnits: 27900,
      regularPriceMinorUnits: 29900,
      salePriceMinorUnits: 27900,
      minPrice: "279.00",
      maxPrice: "319.00",
      currencyCode: "USD",
      currencyMinorUnit: 2,
      onSale: true,
      isInStock: true,
      isOnBackorder: false,
      isPurchasable: true,
      images: ["https://cdn.example.org/maths-1.jpg", "https://cdn.example.org/maths-2.jpg"],
      categories: [{ id: 10, name: "Eurorack & Modular", slug: "eurorack" }],
      brands: [{ id: 20, name: "Make Noise", slug: "make-noise" }],
      tags: [{ id: 30, name: "Analog", slug: "analog" }],
      variations: [
        { id: 402, attributes: [{ name: "Panel", value: "Black & Gold" }] },
        { id: 403, attributes: [{ name: "Panel", value: "Silver" }] },
      ],
    });
    expect(wooProducts[1]?.url).toBe("https://shop.example.org/product/jpy-synth/");
    expect(wooProducts[1]?.price).toBe("45000");
    expect(wooProducts[1]?.isInStock).toBe(false);
    expect(wooProducts[1]?.isOnBackorder).toBe(true);
    expect(wooProducts[2]?.price).toBe("0.05");
    expect(wooProducts[2]?.images).toEqual([
      "https://shop.example.org/wp-content/uploads/low.jpg",
      "https://cdn.example.org/low.jpg",
    ]);

    // Enriched Shopify variants preserve inventoryPolicy and featuredImage when present
    const shopifyProducts = parseShopifyProductsJson(
      {
        products: [
          {
            id: 10,
            handle: "optomix",
            title: "Optomix",
            variants: [
              {
                id: 101,
                title: "Black",
                price: "215.00",
                available: true,
                inventory_policy: "continue",
                featured_image: { src: "//cdn.shopify.com/optomix-black.jpg" },
              },
              {
                id: 102,
                title: "Silver",
                price: "215.00",
                available: false,
                featured_image: null,
              },
            ],
          },
        ],
      },
      "https://shop.example.org"
    );

    expect(shopifyProducts[0]?.variants[0]?.inventoryPolicy).toBe("continue");
    expect(shopifyProducts[0]?.variants[0]?.featuredImage).toBe(
      "https://cdn.shopify.com/optomix-black.jpg"
    );
    expect("inventoryPolicy" in (shopifyProducts[0]?.variants[1] ?? {})).toBe(false);
    expect("featuredImage" in (shopifyProducts[0]?.variants[1] ?? {})).toBe(false);
  });

  it("extractCleanDomText preserves table-based layout content and strips non-visible tags", () => {
    const legacyTableHtml = `<!doctype html>
    <html>
      <head>
        <title>Hidden Head Title</title>
        <style>.price { color: red; }</style>
      </head>
      <body>
        <script>const hidden = "secret";</script>
        <noscript>Enable JS</noscript>
        <svg><text>SVG icon</text></svg>
        <table>
          <tr><td>Make Noise &amp; Maths</td><td>$299.00&nbsp;USD</td></tr>
          <tr><td>In Stock</td><td>Ships&mdash;Today</td></tr>
        </table>
      </body>
    </html>`;

    const text = extractCleanDomText(legacyTableHtml);
    expect(text).toBe("Make Noise & Maths\n$299.00 USD\nIn Stock\nShips—Today");
    expect(text).not.toContain("Hidden Head Title");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("SVG icon");

    const fromDoc = extractCleanDomText(parseHtmlDocument(legacyTableHtml));
    expect(fromDoc).toBe(text);
    expect(extractCleanDomText("   ")).toBe("");

    // Separates <option> tags and strips zero-width invisible characters
    expect(
      extractCleanDomText(
        "<select><option>Black\u200b</option><option>\ufeffSilver</option></select><hr>Done"
      )
    ).toBe("Black\nSilver\nDone");
  });
});
