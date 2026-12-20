import { afterEach, describe, expect, it, vi } from "vitest";
import { createCfBrowserFetcher } from "../src/cf/browser-fetcher.js";
import {
  type ContextDevScrapeFetchResponse,
  type ContextDevScrapeRequest,
  DailyBudgetExhaustedError,
  type DailyBudgetStore,
  type FetchResponse,
  type Fetcher,
  assertSafeUrl,
  buildConditionalRequestHeaders,
  classifyBlockResponse,
  createContextDevFetcher,
  createEscalatingFetcher,
  createHttpFetcher,
  createMemoryEscalationHintStore,
  createZyteFetcher,
  decodeResponseBytes,
  extractCapturedResponseHeaders,
  fetchTextCapped,
  hydrateHtmlWithContextMetadata,
  isChallengeOrBlockedResponse,
  isSameConditionalResourceUrl,
  isSoftNotFoundResponse,
  isStorefrontLockoutResponse,
  isValidatorWithinMaxAge,
  parseCharsetFromContentType,
  parseRetryAfterMs,
  sanitizeEtagHeader,
  sanitizeHttpValidatorHeader,
  sanitizeLastModifiedHeader,
  stripConditionalRequestHeaders,
  wrapWithDailyBudget,
} from "../src/core/fetch/index.js";
import {
  extractSubstackPostSlug,
  fetchSubstackArchivePage,
  fetchSubstackPost,
  fetchSubstackPostByUrl,
} from "../src/core/parse/substack-api.js";
import { ContextDevApiError } from "../src/core/search/index.js";

describe("SSRF guard and fetchTextCapped", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blocks private IPv4, loopback, IPv4-mapped IPv6, and link-local addresses", () => {
    expect(assertSafeUrl("https://boomkat.com/products/example").hostname).toBe("boomkat.com");
    expect(() => assertSafeUrl("http://127.0.0.1:8787")).toThrow();
    expect(() => assertSafeUrl("http://169.254.169.254/latest/meta-data")).toThrow();
    expect(() => assertSafeUrl("http://10.0.0.1")).toThrow();
    expect(() => assertSafeUrl("http://172.16.5.4")).toThrow();
    expect(() => assertSafeUrl("http://192.168.1.1")).toThrow();
    expect(() => assertSafeUrl("http://100.64.0.1")).toThrow();
    expect(() => assertSafeUrl("http://[::ffff:127.0.0.1]/")).toThrow();
    expect(() => assertSafeUrl("http://[fe80::1]/")).toThrow();
    expect(() => assertSafeUrl("http://[feb0::1]/")).toThrow();
    expect(() => assertSafeUrl("https://user:pass@example.com/")).toThrow();
    expect(() => assertSafeUrl("file:///etc/passwd")).toThrow();
  });

  it("enforces byte caps, handles redirects safely, and preserves 304 semantics", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "/final.xml" },
        })
      )
      .mockResolvedValueOnce(
        new Response("<rss>ok</rss>", {
          status: 200,
          headers: {
            "content-type": "application/rss+xml",
            etag: '"v1"',
          },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchTextCapped("https://example.org/start", {
      userAgent: "test-agent/1.0",
    });
    expect(res).toEqual({
      status: 200,
      finalUrl: "https://example.org/final.xml",
      etag: '"v1"',
      lastModified: null,
      contentType: "application/rss+xml",
      body: "<rss>ok</rss>",
      notModified: false,
    });

    const firstCallHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(firstCallHeaders.get("user-agent")).toBe("test-agent/1.0");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("x".repeat(200), {
          status: 200,
          headers: { "content-length": "200" },
        })
      )
    );
    await expect(fetchTextCapped("https://example.org/big", { maxBytes: 50 })).rejects.toThrow(
      /exceeds cap/
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 304,
          headers: { etag: '"e1"', "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT" },
        })
      )
    );
    const notMod = await fetchTextCapped("https://example.org/feed");
    expect(notMod.notModified).toBe(true);
    expect(notMod.status).toBe(304);
  });
});

describe("Fetcher transport and escalation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("createZyteFetcher handles HTTP base64 decoding and browser networkCapture JSON", async () => {
    const htmlBase64 = Buffer.from("<html><body><h1>Store</h1></body></html>", "utf8").toString(
      "base64"
    );
    const jsonBase64 = Buffer.from(
      JSON.stringify({ price: 24.99, inStock: true }),
      "utf8"
    ).toString("base64");

    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://shop.example.com/item",
            statusCode: 200,
            httpResponseBody: htmlBase64,
            httpResponseHeaders: [{ name: "Content-Type", value: "text/html" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://shop.example.com/spa",
            statusCode: 200,
            browserHtml: "<html><body><main>Rendered</main></body></html>",
            networkCapture: [
              {
                url: "https://shop.example.com/api/product/123.json",
                statusCode: 200,
                httpResponseHeaders: { "content-type": "application/json" },
                httpResponseBody: jsonBase64,
              },
              {
                url: "https://shop.example.com/style.css",
                statusCode: 200,
                httpResponseHeaders: { "content-type": "text/css" },
                httpResponseBody: Buffer.from("body { color: black; }").toString("base64"),
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

    const zyte = createZyteFetcher({
      apiKey: "zyte-secret",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const httpRes = await zyte.fetch({ url: "https://shop.example.com/item" });
    expect(httpRes.tierUsed).toBe("zyte_http");
    expect(httpRes.body).toContain("<h1>Store</h1>");
    expect(httpRes.contentType).toBe("text/html");

    const browserRes = await zyte.fetch({
      url: "https://shop.example.com/spa",
      captureJsonResponses: true,
    });
    expect(browserRes.tierUsed).toBe("zyte_browser");
    expect(browserRes.body).toContain("<main>Rendered</main>");
    expect(browserRes.capturedJsonResponses).toEqual([
      {
        url: "https://shop.example.com/api/product/123.json",
        status: 200,
        body: JSON.stringify({ price: 24.99, inStock: true }),
      },
    ]);
  });

  it("createEscalatingFetcher escalates on 403/CF challenge and respects canEscalate budget gate", async () => {
    const httpFetcher = createHttpFetcher({
      fetchText: vi
        .fn()
        .mockResolvedValueOnce({
          status: 403,
          finalUrl: "https://shop.example.com/p/1",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "<html><title>Just a moment...</title></html>",
          notModified: false,
        })
        .mockResolvedValueOnce({
          status: 403,
          finalUrl: "https://shop.example.com/p/2",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Forbidden",
          notModified: false,
        }),
    });

    const fallbackFetcher = {
      fetch: vi.fn().mockResolvedValue({
        status: 200,
        finalUrl: "https://shop.example.com/p/1",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "<html><body>Product details</body></html>",
        notModified: false,
        tierUsed: "zyte_http" as const,
      }),
    };

    const escalations: string[] = [];
    let allowEscalation = true;
    const escalating = createEscalatingFetcher([httpFetcher, fallbackFetcher], {
      canEscalate: () => allowEscalation,
      onEscalate: (info) => {
        escalations.push(`${info.fromTier}->${info.toTierIndex}:${info.reason}`);
      },
    });

    const first = await escalating.fetch({ url: "https://shop.example.com/p/1" });
    expect(first.status).toBe(200);
    expect(first.tierUsed).toBe("zyte_http");
    expect(escalations).toEqual(["http->1:response_status_403"]);

    allowEscalation = false;
    const second = await escalating.fetch({ url: "https://shop.example.com/p/2" });
    expect(second.status).toBe(403);
    expect(second.tierUsed).toBe("http");
    expect(isChallengeOrBlockedResponse(second)).toBe(true);
  });

  it("allows fdrrecords.com and fc-vinyl.de while blocking localhost variants, internal, 64:ff9b::, and 224.0.0.1", () => {
    expect(assertSafeUrl("https://fdrrecords.com/releases").hostname).toBe("fdrrecords.com");
    expect(assertSafeUrl("https://fc-vinyl.de/shop").hostname).toBe("fc-vinyl.de");

    expect(() => assertSafeUrl("http://localhost./")).toThrow();
    expect(() => assertSafeUrl("http://app.localhost/")).toThrow();
    expect(() => assertSafeUrl("http://metadata.google.internal./computeMetadata/v1/")).toThrow();
    expect(() => assertSafeUrl("http://[64:ff9b::127.0.0.1]/")).toThrow();
    expect(() => assertSafeUrl("http://224.0.0.1/")).toThrow();
  });

  it("fetchTextCapped times out during streaming body, strips headers on cross-origin redirect, merges headers case-insensitively, and gunzips .xml.gz with cap", async () => {
    // 1. Streaming body timeout
    let streamCancelled = false;
    const hangingStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        streamCancelled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(hangingStream, { status: 200 })));
    await expect(
      fetchTextCapped("https://example.org/slow-stream", { timeoutMs: 30 })
    ).rejects.toThrow(/timed out/i);
    expect(streamCancelled).toBe(true);

    // 2. Case-insensitive header override + cross-origin redirect header stripping
    const redirectFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example.net/final" },
        })
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", redirectFetch);

    await fetchTextCapped("https://origin.example.org/start", {
      headers: {
        accept: "application/json",
        Authorization: "Bearer secret",
        Cookie: "sid=123",
        "If-None-Match": '"v1"',
        "If-Modified-Since": "Mon, 01 Dec 2026 00:00:00 GMT",
        "X-Keep": "yes",
      },
    });

    const req1Headers = new Headers(redirectFetch.mock.calls[0]?.[1]?.headers);
    expect(req1Headers.get("accept")).toBe("application/json");
    expect(req1Headers.get("authorization")).toBe("Bearer secret");

    const req2Headers = new Headers(redirectFetch.mock.calls[1]?.[1]?.headers);
    expect(req2Headers.get("authorization")).toBeNull();
    expect(req2Headers.get("cookie")).toBeNull();
    expect(req2Headers.get("if-none-match")).toBe('"v1"');
    expect(req2Headers.get("if-modified-since")).toBe("Mon, 01 Dec 2026 00:00:00 GMT");
    expect(req2Headers.get("x-keep")).toBe("yes");
    expect(req2Headers.get("accept")).toBe("application/json");

    // 3. .xml.gz gunzip + decompressed byte cap
    const xmlText = `<urlset>${"<url><loc>https://example.org/a</loc></url>".repeat(20)}</urlset>`;
    const compressedBuffer = await new Response(
      new Blob([xmlText]).stream().pipeThrough(new CompressionStream("gzip"))
    ).arrayBuffer();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(compressedBuffer, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
      )
    );
    const gunzipped = await fetchTextCapped("https://example.org/sitemap.xml.gz");
    expect(gunzipped.body).toBe(xmlText);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(compressedBuffer, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
      )
    );
    await expect(
      fetchTextCapped("https://example.org/sitemap.xml.gz", {
        maxBytes: compressedBuffer.byteLength + 10,
      })
    ).rejects.toThrow(/exceeded .* bytes cap/i);
  });

  it("createZyteFetcher sends xhr/fetch filters, reads entry.headers, extracts product, skips oversized JSON, and guards invalid base64", async () => {
    const oversizedJsonBase64 = Buffer.from(
      JSON.stringify({ big: "a".repeat(270 * 1024) }),
      "utf8"
    ).toString("base64");
    const validJsonBase64 = Buffer.from(JSON.stringify({ ok: true }), "utf8").toString("base64");

    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://shop.example.com/p/1",
            statusCode: 200,
            browserHtml: "<html><body>Product</body></html>",
            product: {
              name: "Test Vinyl LP",
              price: "29.99",
              currency: "USD",
              sku: "LP-001",
            },
            networkCapture: [
              {
                url: "https://shop.example.com/api/small.json",
                statusCode: 200,
                headers: [{ name: "Content-Type", value: "application/json" }],
                httpResponseBody: validJsonBase64,
              },
              {
                url: "https://shop.example.com/api/huge.json",
                statusCode: 200,
                headers: { "content-type": "application/json" },
                httpResponseBody: oversizedJsonBase64,
              },
              {
                url: "https://shop.example.com/api/corrupt.json",
                statusCode: 200,
                headers: { "content-type": "application/json" },
                httpResponseBody: "!!!not-valid-base64!!!",
              },
              {
                url: "https://shop.example.com/logo.png",
                statusCode: 200,
                headers: { "content-type": "image/png" },
                httpResponseBody: "!!!should-not-decode!!!",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://shop.example.com/p/2",
            statusCode: 200,
            httpResponseBody: "!!!not-valid-base64!!!",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

    const zyte = createZyteFetcher({
      apiKey: "zyte-secret",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const res = await zyte.fetch({
      url: "https://shop.example.com/p/1",
      captureJsonResponses: true,
      extractProduct: true,
    });

    const sentPayload = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body ?? "{}")) as {
      product?: boolean;
      networkCapture?: unknown[];
    };
    expect(sentPayload.product).toBe(true);
    expect(sentPayload.networkCapture).toEqual([
      { filterType: "resourceType", value: "xhr", httpResponseBody: true },
      { filterType: "resourceType", value: "fetch", httpResponseBody: true },
    ]);

    expect(res.extractedProduct).toEqual({
      name: "Test Vinyl LP",
      price: "29.99",
      currency: "USD",
      sku: "LP-001",
    });
    expect(res.capturedJsonResponses).toEqual([
      {
        url: "https://shop.example.com/api/small.json",
        status: 200,
        body: JSON.stringify({ ok: true }),
      },
    ]);

    await expect(zyte.fetch({ url: "https://shop.example.com/p/2" })).rejects.toThrow(
      /invalid base64/i
    );
  });

  it("createEscalatingFetcher checks canEscalate before onEscalate, skips escalation on SSRF error, propagates tier-1 errors with onTierError, and skips non-browser tiers", async () => {
    // 1. canEscalate checked before onEscalate
    const http403: ReturnType<typeof createHttpFetcher> = {
      capabilities: { browser: false },
      fetch: vi.fn().mockResolvedValue({
        status: 403,
        finalUrl: "https://shop.example.com/1",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "Blocked",
        notModified: false,
        tierUsed: "http",
      }),
    };
    const tier1 = {
      capabilities: { browser: true },
      fetch: vi.fn().mockResolvedValue({
        status: 200,
        finalUrl: "https://shop.example.com/1",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "ok",
        notModified: false,
        tierUsed: "zyte_browser" as const,
      }),
    };
    const onEscalateSpy = vi.fn();
    const gated = createEscalatingFetcher([http403, tier1], {
      canEscalate: () => false,
      onEscalate: onEscalateSpy,
    });
    const gatedRes = await gated.fetch({ url: "https://shop.example.com/1" });
    expect(gatedRes.status).toBe(403);
    expect(onEscalateSpy).not.toHaveBeenCalled();
    expect(tier1.fetch).not.toHaveBeenCalled();

    // 2. SSRF error does not escalate
    const ssrfTier0 = createHttpFetcher();
    const spyTier1 = { fetch: vi.fn() };
    const ssrfEscalating = createEscalatingFetcher([ssrfTier0, spyTier1]);
    await expect(ssrfEscalating.fetch({ url: "http://127.0.0.1/secret" })).rejects.toThrow(
      /Blocked private or local hostname/
    );
    expect(spyTier1.fetch).not.toHaveBeenCalled();

    // 3. Tier-1 error propagation + onTierError
    const failingTier1 = {
      capabilities: { browser: true },
      fetch: vi.fn().mockRejectedValue(new Error("Zyte 502 upstream timeout")),
    };
    const tierErrors: Array<{ tierIndex: number; url: string; message: string }> = [];
    const errorPropagating = createEscalatingFetcher([http403, failingTier1], {
      onTierError: ({ tierIndex, url, error }) => {
        tierErrors.push({
          tierIndex,
          url,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });
    await expect(errorPropagating.fetch({ url: "https://shop.example.com/1" })).rejects.toThrow(
      "Zyte 502 upstream timeout"
    );
    expect(tierErrors).toEqual([
      {
        tierIndex: 1,
        url: "https://shop.example.com/1",
        message: "Zyte 502 upstream timeout",
      },
    ]);

    // 4. Skips non-browser tier on captureJsonResponses
    const httpTierSpy = {
      capabilities: { browser: false, networkCapture: false, productExtraction: false },
      fetch: vi.fn(),
    };
    const browserTier = {
      capabilities: { browser: true, networkCapture: true, productExtraction: true },
      fetch: vi.fn().mockResolvedValue({
        status: 200,
        finalUrl: "https://shop.example.com/spa",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "<html></html>",
        notModified: false,
        tierUsed: "zyte_browser" as const,
        capturedJsonResponses: [],
      }),
    };
    const browserOnly = createEscalatingFetcher([httpTierSpy, browserTier]);
    const browserRes = await browserOnly.fetch({
      url: "https://shop.example.com/spa",
      captureJsonResponses: true,
    });
    expect(browserRes.tierUsed).toBe("zyte_browser");
    expect(httpTierSpy.fetch).not.toHaveBeenCalled();
    expect(browserTier.fetch).toHaveBeenCalledTimes(1);
  });

  it("substack-api rejects SSRF URLs via fetchTextCapped", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchSubstackPostByUrl("http://127.0.0.1/p/test")).rejects.toThrow(
      /Blocked private or local hostname/
    );
    await expect(fetchSubstackPost("http://169.254.169.254", "test")).rejects.toThrow(
      /Blocked private or local hostname/
    );
    await expect(fetchSubstackArchivePage("http://10.0.0.1/", 0)).rejects.toThrow(
      /Blocked private or local hostname/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("createCfBrowserFetcher sends gotoOptions and parses optional statusCode/finalUrl", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          statusCode: 202,
          finalUrl: "https://store.example.org/final-page",
          result: "<html><body>Rendered</body></html>",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );

    const cfBrowser = createCfBrowserFetcher({
      accountId: "acc/123",
      apiToken: "tok-abc",
      gotoOptions: { waitUntil: "domcontentloaded", timeout: 12000 },
      rejectResourceTypes: ["image", "font"],
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(cfBrowser.capabilities).toEqual({
      browser: true,
      networkCapture: false,
      productExtraction: false,
    });

    const res = await cfBrowser.fetch({ url: "https://store.example.org/p/1" });
    expect(res.status).toBe(202);
    expect(res.finalUrl).toBe("https://store.example.org/final-page");

    const [endpointCalled, initCalled] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(endpointCalled).toContain("/accounts/acc%2F123/browser-rendering/content");
    expect(JSON.parse(String(initCalled.body))).toEqual({
      url: "https://store.example.org/p/1",
      gotoOptions: { waitUntil: "domcontentloaded", timeout: 12000 },
      rejectResourceTypes: ["image", "font"],
    });
  });

  it("createEscalatingFetcher selects default-http Zyte tier over http and cfBrowser when captureJsonResponses is true", async () => {
    const httpFetch = vi.fn();
    const httpTier = createHttpFetcher({ fetchText: httpFetch });

    const zyteFetchFn = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          url: "https://spa.example.com/item",
          statusCode: 200,
          browserHtml: "<html><body><main>SPA</main></body></html>",
          networkCapture: [
            {
              url: "https://spa.example.com/api/item.json",
              statusCode: 200,
              headers: { "content-type": "application/json" },
              httpResponseBody: Buffer.from(JSON.stringify({ ok: true })).toString("base64"),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const zyteTier = createZyteFetcher({
      apiKey: "zyte-key",
      fetchFn: zyteFetchFn as unknown as typeof fetch,
    });

    const cfBrowserFetchFn = vi.fn();
    const cfBrowserTier = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      fetchFn: cfBrowserFetchFn as unknown as typeof fetch,
    });

    const escalating = createEscalatingFetcher([httpTier, cfBrowserTier, zyteTier]);
    const res = await escalating.fetch({
      url: "https://spa.example.com/item",
      captureJsonResponses: true,
    });

    expect(res.tierUsed).toBe("zyte_browser");
    expect(res.capturedJsonResponses).toHaveLength(1);
    expect(httpFetch).not.toHaveBeenCalled();
    expect(cfBrowserFetchFn).not.toHaveBeenCalled();
  });

  it("blocks IPv4-compatible IPv6, Teredo, single-label internal hostnames, invalid maxRedirects, and wraps malformed redirect Location", async () => {
    expect(() => assertSafeUrl("http://[::7f00:1]/")).toThrow(/Blocked private or local hostname/);
    expect(() => assertSafeUrl("http://[::127.0.0.1]/")).toThrow(
      /Blocked private or local hostname/
    );
    expect(() => assertSafeUrl("http://[::10.0.0.1]/")).toThrow(
      /Blocked private or local hostname/
    );
    expect(() => assertSafeUrl("http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/")).toThrow(
      /Blocked private or local hostname/
    );
    expect(() => assertSafeUrl("http://[2001::1]/")).toThrow(/Blocked private or local hostname/);
    expect(() => assertSafeUrl("http://metadata/computeMetadata/v1/")).toThrow(
      /Blocked private or local hostname/
    );
    expect(() => assertSafeUrl("http://redis/")).toThrow(/Blocked private or local hostname/);
    expect(assertSafeUrl("https://[2606:4700:4700::1111]/").hostname).toBe(
      "[2606:4700:4700::1111]"
    );

    await expect(
      fetchTextCapped("https://example.org/", { maxRedirects: Number.NaN })
    ).rejects.toThrow(/Invalid maxRedirects/);
    await expect(fetchTextCapped("https://example.org/", { maxRedirects: -1 })).rejects.toThrow(
      /Invalid maxRedirects/
    );

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { location: "http://[::1" } })
        )
    );
    const fallbackSpy = { fetch: vi.fn() };
    const escalating = createEscalatingFetcher([createHttpFetcher(), fallbackSpy]);
    await expect(escalating.fetch({ url: "https://example.org/bad-redir" })).rejects.toThrow(
      /^Invalid URL:/
    );
    expect(fallbackSpy.fetch).not.toHaveBeenCalled();
  });

  it("createEscalatingFetcher exposes capabilities and accurately routes explicit tier and extractProduct requests", async () => {
    const httpFetch = vi.fn().mockResolvedValue({
      status: 200,
      finalUrl: "https://shop.example.com/h",
      etag: null,
      lastModified: null,
      contentType: "text/html",
      body: "http",
      notModified: false,
    });
    const httpTier = createHttpFetcher({ fetchText: httpFetch });

    const zyteFetchFn = vi.fn().mockImplementation(async (_endpoint, init) => {
      const payload = JSON.parse(String((init as RequestInit).body)) as {
        httpResponseBody?: boolean;
        browserHtml?: boolean;
        product?: boolean;
      };
      return new Response(
        JSON.stringify({
          url: "https://shop.example.com/z",
          statusCode: 200,
          ...(payload.browserHtml
            ? { browserHtml: "<html>zyte-browser</html>" }
            : { httpResponseBody: Buffer.from("<html>zyte-http</html>").toString("base64") }),
          ...(payload.product ? { product: { name: "Vinyl LP" } } : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const zyteTier = createZyteFetcher({
      apiKey: "key",
      fetchFn: zyteFetchFn as unknown as typeof fetch,
    });

    const cfFetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: "<html>cf-browser</html>" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const cfTier = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      fetchFn: cfFetchFn as unknown as typeof fetch,
    });

    // Order zyteTier BEFORE cfTier to prove explicit tier:"cf_browser" still routes to cfTier
    const escalating = createEscalatingFetcher([httpTier, zyteTier, cfTier]);
    expect(escalating.capabilities).toEqual({
      browser: true,
      networkCapture: true,
      productExtraction: true,
    });
    expect(escalating.supportedTiers).toEqual(["http", "zyte_http", "zyte_browser", "cf_browser"]);

    const cfRes = await escalating.fetch({
      url: "https://shop.example.com/cf",
      tier: "cf_browser",
    });
    expect(cfRes.tierUsed).toBe("cf_browser");
    expect(cfFetchFn).toHaveBeenCalledTimes(1);
    expect(zyteFetchFn).not.toHaveBeenCalled();

    const zyteHttpRes = await escalating.fetch({
      url: "https://shop.example.com/zh",
      tier: "zyte_http",
    });
    expect(zyteHttpRes.tierUsed).toBe("zyte_http");
    expect(httpFetch).not.toHaveBeenCalled();
    expect(zyteFetchFn).toHaveBeenCalledTimes(1);

    const productRes = await escalating.fetch({
      url: "https://shop.example.com/prod",
      extractProduct: true,
    });
    expect(productRes.extractedProduct).toEqual({ name: "Vinyl LP" });
    expect(httpFetch).not.toHaveBeenCalled();
    expect(cfFetchFn).toHaveBeenCalledTimes(1);
    expect(zyteFetchFn).toHaveBeenCalledTimes(2);

    // Requesting unavailable explicit tier fails fast
    const noCf = createEscalatingFetcher([httpTier, zyteTier]);
    await expect(
      noCf.fetch({ url: "https://shop.example.com/cf", tier: "cf_browser" })
    ).rejects.toThrow(/No eligible fetcher tiers/);
  });

  it("hardens createZyteFetcher (timeoutMs, maxBytes, gzip, base64 pre-check), createCfBrowserFetcher (apiToken, null JSON, maxBytes, timeout sync), isChallengeOrBlockedResponse, and substack-api", async () => {
    // 1. isChallengeOrBlockedResponse must not false-positive on HTTP 200 prose
    expect(
      isChallengeOrBlockedResponse({
        status: 200,
        finalUrl: "https://zine.example.org/review",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: '<html><head><title>Just a moment...</title></head><body><p>"Just a moment..." sang the vocalist.</p></body></html>',
        notModified: false,
        tierUsed: "http",
      })
    ).toBe(false);
    expect(
      isChallengeOrBlockedResponse({
        status: 200,
        finalUrl: "https://blocked.example.org/",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing...</body></html>",
        notModified: false,
        tierUsed: "http",
      })
    ).toBe(true);

    // 2. createCfBrowserFetcher validations + null JSON + maxBytes + gotoOptions.timeout sync
    expect(() => createCfBrowserFetcher({ accountId: "acc-only" })).toThrow(/requires `apiToken`/);

    const nullJsonCf = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      fetchFn: vi
        .fn()
        .mockResolvedValue(
          new Response("null", { status: 200, headers: { "content-type": "application/json" } })
        ) as unknown as typeof fetch,
    });
    await expect(nullJsonCf.fetch({ url: "https://store.example.org/" })).rejects.toThrow(
      /unexpected JSON payload/
    );

    const cfTimeoutSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: "A".repeat(200) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const cfSynced = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      gotoOptions: { waitUntil: "load", timeout: 20_000 },
      fetchFn: cfTimeoutSpy as unknown as typeof fetch,
    });
    await expect(
      cfSynced.fetch({ url: "https://store.example.org/", timeoutMs: 7_500, maxBytes: 50 })
    ).rejects.toThrow(/exceeded 50 bytes cap/);
    const cfBodySent = JSON.parse(String(cfTimeoutSpy.mock.calls[0]?.[1]?.body ?? "{}")) as {
      gotoOptions?: { timeout?: number };
    };
    expect(cfBodySent.gotoOptions?.timeout).toBe(7_500);

    // 3. createZyteFetcher: timeoutMs/maxBytes validation, gzip decompression, and pre-atob oversized XHR skip
    const gzXml = "<urlset><url><loc>https://store.example.org/p/1</loc></url></urlset>";
    const gzBytes = new Uint8Array(
      await new Response(
        new Blob([gzXml]).stream().pipeThrough(new CompressionStream("gzip"))
      ).arrayBuffer()
    );
    const gzBase64 = Buffer.from(gzBytes).toString("base64");
    const hugeB64 = Buffer.from(JSON.stringify({ big: "z".repeat(270 * 1024) })).toString("base64");

    const zyteMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://store.example.org/sitemap.xml.gz",
            statusCode: 200,
            httpResponseBody: gzBase64,
            httpResponseHeaders: { "content-type": "application/octet-stream" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://store.example.org/spa",
            statusCode: 200,
            browserHtml: "<html>ok</html>",
            networkCapture: [
              {
                url: "https://store.example.org/api/huge.json",
                statusCode: 200,
                headers: { "content-type": "application/json" },
                httpResponseBody: hugeB64,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

    const zyte = createZyteFetcher({
      apiKey: "key",
      fetchFn: zyteMock as unknown as typeof fetch,
    });
    await expect(
      zyte.fetch({ url: "https://store.example.org/", timeoutMs: Number.NaN })
    ).rejects.toThrow(/Invalid timeoutMs/);
    await expect(zyte.fetch({ url: "https://store.example.org/", maxBytes: 0 })).rejects.toThrow(
      /Invalid maxBytes/
    );

    const gzRes = await zyte.fetch({
      url: "https://store.example.org/sitemap.xml.gz",
      decompressGzip: true,
      maxBytes: 1024,
    });
    expect(gzRes.body).toBe(gzXml);

    const atobSpy = vi.spyOn(globalThis, "atob");
    try {
      const xhrRes = await zyte.fetch({
        url: "https://store.example.org/spa",
        captureJsonResponses: true,
      });
      expect(xhrRes.capturedJsonResponses).toEqual([]);
      expect(atobSpy).not.toHaveBeenCalled();
    } finally {
      atobSpy.mockRestore();
    }

    // 4. substack-api path traversal & baseOrigin normalization
    expect(extractSubstackPostSlug("https://pub.substack.com/p/%2e%2e")).toBeNull();
    expect(extractSubstackPostSlug("https://pub.substack.com/p/..")).toBeNull();
    await expect(fetchSubstackPost("https://pub.substack.com", "..")).rejects.toThrow(
      /Invalid Substack post slug/
    );
    await expect(fetchSubstackPost("https://pub.substack.com", "%2e%2e")).rejects.toThrow(
      /Invalid Substack post slug/
    );
    await expect(fetchSubstackPost("https://pub.substack.com", "../archive")).rejects.toThrow(
      /Invalid Substack post slug/
    );

    const subFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));
    vi.stubGlobal("fetch", subFetch);
    await fetchSubstackArchivePage("https://pub.substack.com/archive?foo=1#bar", 0, 5);
    expect(subFetch.mock.calls[0]?.[0]).toBe(
      "https://pub.substack.com/api/v1/archive?sort=new&limit=5&offset=0"
    );

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("null", { status: 200 })));
    expect(await fetchSubstackPost("https://pub.substack.com", "my-post")).toBeNull();
  });

  it("refuses routing browser tiers to browser:false fetchers, skips escalation on maxBytes overflow, sanitizes NaN gotoOptions.timeout, and gunzips Content-Encoding: gzip in Zyte", async () => {
    // 1. browser:false custom fetcher must not receive explicit cf_browser request
    const nonBrowserOnly = {
      capabilities: { browser: false },
      fetch: vi.fn(),
    };
    const escNoBrowser = createEscalatingFetcher([nonBrowserOnly]);
    await expect(
      escNoBrowser.fetch({ url: "https://shop.example.org/spa", tier: "cf_browser" })
    ).rejects.toThrow(/No eligible fetcher tiers/);
    expect(nonBrowserOnly.fetch).not.toHaveBeenCalled();

    // 2. maxBytes cap error does not escalate to paid fallback tier
    const hugeHttp = createHttpFetcher({
      fetchText: vi.fn().mockRejectedValue(new Error("Response body exceeded 1024 bytes cap")),
    });
    const paidFallback = { capabilities: { browser: true }, fetch: vi.fn() };
    const escCapped = createEscalatingFetcher([hugeHttp, paidFallback]);
    await expect(escCapped.fetch({ url: "https://shop.example.org/huge" })).rejects.toThrow(
      /exceeded 1024 bytes cap/
    );
    expect(paidFallback.fetch).not.toHaveBeenCalled();

    // 3. createCfBrowserFetcher sanitizes invalid gotoOptions.timeout
    const cfFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: "<html>ok</html>" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const cfBrowser = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      gotoOptions: { waitUntil: "load", timeout: Number.NaN },
      fetchFn: cfFetch as unknown as typeof fetch,
    });
    await cfBrowser.fetch({ url: "https://shop.example.org/p/1", timeoutMs: 9000 });
    const sentBody = JSON.parse(String((cfFetch.mock.calls[0]?.[1] as RequestInit).body)) as {
      gotoOptions: { timeout: number };
    };
    expect(sentBody.gotoOptions.timeout).toBe(9000);

    // 4. createZyteFetcher decompresses raw httpResponseBody with Content-Encoding: gzip
    const rawText = "<html><body>Gzipped via Content-Encoding</body></html>";
    const gzBytes = new Uint8Array(
      await new Response(
        new Blob([rawText]).stream().pipeThrough(new CompressionStream("gzip"))
      ).arrayBuffer()
    );
    const zyteGzFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          url: "https://shop.example.org/page",
          statusCode: 200,
          httpResponseHeaders: [
            { name: "Content-Type", value: "text/html" },
            { name: "Content-Encoding", value: "gzip" },
          ],
          httpResponseBody: Buffer.from(gzBytes).toString("base64"),
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const zyte = createZyteFetcher({
      apiKey: "key",
      fetchFn: zyteGzFetch as unknown as typeof fetch,
    });
    const zyteRes = await zyte.fetch({ url: "https://shop.example.org/page" });
    expect(zyteRes.body).toBe(rawText);
  });

  it("preserves If-None-Match and If-Modified-Since while stripping Authorization and Cookie across cross-origin redirects", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", {
          status: 302,
          headers: { location: "https://cdn.example.net/feed.xml" },
        })
      )
      .mockResolvedValueOnce(
        new Response("<rss><channel><title>OK</title></channel></rss>", {
          status: 200,
          headers: { "content-type": "application/xml" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    await fetchTextCapped("https://origin.example.org/feed.xml", {
      headers: {
        Authorization: "Bearer secret",
        Cookie: "sid=123",
        "If-None-Match": '"v1"',
        "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
      },
    });

    const redirectedInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const redirectedHeaders = new Headers(redirectedInit?.headers);
    expect(redirectedHeaders.get("authorization")).toBeNull();
    expect(redirectedHeaders.get("cookie")).toBeNull();
    expect(redirectedHeaders.get("if-none-match")).toBe('"v1"');
    expect(redirectedHeaders.get("if-modified-since")).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
  });

  it("createZyteFetcher excludes If-None-Match and If-Modified-Since from customHttpRequestHeaders", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          url: "https://shop.example.org/p/1",
          statusCode: 200,
          httpResponseBody: Buffer.from("<html>ok</html>").toString("base64"),
          httpResponseHeaders: [{ name: "Content-Type", value: "text/html" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const zyte = createZyteFetcher({
      apiKey: "secret",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await zyte.fetch({
      url: "https://shop.example.org/p/1",
      headers: {
        "If-None-Match": '"etag-1"',
        "if-modified-since": "Mon, 01 Dec 2026 00:00:00 GMT",
        Host: "spoofed.example.org",
        Accept: "text/html",
        "X-Custom": "keep-me",
      },
    });

    const sentPayload = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body ?? "{}")) as {
      customHttpRequestHeaders?: Array<{ name: string; value: string }>;
    };
    expect(sentPayload.customHttpRequestHeaders).toEqual([
      { name: "Accept", value: "text/html" },
      { name: "X-Custom", value: "keep-me" },
    ]);
  });

  it("detects Shopify /password lockouts and Akamai, DataDome, Sucuri, and PerimeterX blocks without false positives", async () => {
    const makeRes = (overrides: Partial<FetchResponse>): FetchResponse => ({
      status: 200,
      finalUrl: "https://shop.example.org/products/synth-1",
      etag: null,
      lastModified: null,
      contentType: "text/html",
      body: "",
      notModified: false,
      tierUsed: "http",
      ...overrides,
    });

    // 1. Shopify /password lockout via hidden form_type input (detected as lockout AND blocked)
    const lockoutRes = makeRes({
      finalUrl: "https://shop.example.org/password",
      body: '<form method="post" action="/password"><input type="hidden" name="form_type" value="storefront_password" /></form>',
    });
    expect(isChallengeOrBlockedResponse(lockoutRes)).toBe(true);
    expect(isStorefrontLockoutResponse(lockoutRes)).toBe(true);

    // Default createEscalatingFetcher must NOT escalate permanent Shopify /password lockouts
    const lockoutTier1 = { capabilities: { browser: true }, fetch: vi.fn() };
    const lockoutEscalating = createEscalatingFetcher([
      { fetch: vi.fn().mockResolvedValue(lockoutRes) },
      lockoutTier1,
    ]);
    const escalatedLockout = await lockoutEscalating.fetch({
      url: "https://shop.example.org/products/synth-1",
    });
    expect(escalatedLockout.finalUrl).toBe("https://shop.example.org/password");
    expect(lockoutTier1.fetch).not.toHaveBeenCalled();

    // Shopify /password lockout via myshopify redirect
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          finalUrl: "https://closed-shop.myshopify.com/password",
          body: "<html><head><title>Opening soon</title></head><body><p>Enter using password</p></body></html>",
        })
      )
    ).toBe(true);

    // Non-Shopify /password blog post should NOT false-positive
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          finalUrl: "https://blog.example.org/password",
          body: "<html><head><title>Password security</title></head><body><p>Use a password manager.</p></body></html>",
        })
      )
    ).toBe(false);

    // Akamai Bot Manager challenge and EdgeSuite Access Denied
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<html><body><script src="/_sec/cp_challenge/sec-3-9.js"></script></body></html>',
        })
      )
    ).toBe(true);
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don\'t have permission to access "http://shop.example.org/" on this server.<p>Reference&#32;#18.a4f23b17.1700000000.12345</p></body></html>',
        })
      )
    ).toBe(true);

    // DataDome captcha-delivery interstitial vs passive telemetry script
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe>',
        })
      )
    ).toBe(true);
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<html><head><script src="https://js.datadome.co/tags.js"></script></head><body><h1>Synth Shop</h1></body></html>',
        })
      )
    ).toBe(false);
    // Passive DataDome + Google reCAPTCHA/hCaptcha must NOT false-positive
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<html><head><script src="https://js.datadome.co/tags.js"></script><script src="https://www.google.com/recaptcha/api.js"></script></head><body><h1>Open Shop</h1></body></html>',
        })
      )
    ).toBe(false);
    // DataDome inline challenge config var dd={'rt':'c'} MUST trigger
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: "<html><head><script>var dd={'rt':'c','cid':'abc'}</script><script src='https://js.datadome.co/tags.js'></script></head></html>",
        })
      )
    ).toBe(true);

    // Sucuri CloudProxy Website Firewall
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: "<html><head><title>Sucuri WebSite Firewall - Access Denied</title></head><body>Contact cloudproxy@sucuri.net</body></html>",
        })
      )
    ).toBe(true);

    // PerimeterX / HUMAN Security captcha vs passive telemetry
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: '<html><head><title>Access to this page has been denied</title></head><body><div id="px-captcha"></div><p>Press &amp; Hold</p></body></html>',
        })
      )
    ).toBe(true);
    expect(
      isChallengeOrBlockedResponse(
        makeRes({
          body: "<html><head><script>window._pxAppId = 'PX12345';</script></head><body><h1>Open Product Page</h1></body></html>",
        })
      )
    ).toBe(false);
  });
});

describe("Context.dev scrape fetcher and metadata hydration", () => {
  it("sends scrape request payload, returns tierUsed context_dev, parses changes, and hydrates metadata", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchFn: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          url: "https://shop.example.org/products/synth-1",
          formats: {
            html: {
              requested: true,
              success: true,
              data: "<main><h1>Analog Synth</h1></main>",
            },
            markdown: { requested: true, success: true, data: "# Analog Synth\n$499.00" },
            changes: {
              requested: true,
              success: true,
              data: {
                status: "changed",
                previousScrapeAt: "2026-12-16T00:00:00Z",
                contentHash: "sha256-xyz",
                diff: "- $549.00\n+ $499.00",
                checks: { content: "changed", etag: "unchanged" },
              },
            },
          },
          metadata: {
            statusCode: 200,
            title: "Analog Synth",
            description: "Semi-modular analog synthesizer",
            canonicalUrl: "https://shop.example.org/products/synth-1",
            alternates: [{ hreflang: "en-us", href: "https://shop.example.org/products/synth-1" }],
            openGraph: {
              siteName: "Synth Shop",
              image: "https://shop.example.org/img/synth.jpg",
            },
            additionalMeta: {
              "product:price:amount": "499.00",
              "product:price:currency": "USD",
              "twitter:card": "summary_large_image",
            },
            jsonLd: [
              {
                "@context": "https://schema.org",
                "@type": "Product",
                name: "Analog Synth",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const fetcher = createContextDevFetcher({
      apiKey: "ctx_secret",
      defaultCountry: "us",
      defaultChangesStreamId: "catalog",
      defaultChangesCompareBy: ["content", "etag"],
      fetchFn,
    });

    expect(fetcher.supportedTiers).toEqual(["context_dev"]);
    expect(fetcher.capabilities).toEqual({
      browser: true,
      networkCapture: false,
      productExtraction: false,
    });

    const req: ContextDevScrapeRequest = {
      url: "https://shop.example.org/products/synth-1",
    };
    const res = (await fetcher.fetch(req)) as ContextDevScrapeFetchResponse;

    expect(capturedBody).toEqual({
      url: "https://shop.example.org/products/synth-1",
      formats: { html: true, markdown: true, changes: true },
      sharedParams: { mainContentOnly: true, country: "US" },
      changesParams: { diff: true, compareBy: ["content", "etag"], streamId: "catalog" },
      timeoutOpts: { milliseconds: 40_000, behavior: "fail" },
    });
    expect(res.tierUsed).toBe("context_dev");
    expect(res.status).toBe(200);
    expect(res.markdown).toBe("# Analog Synth\n$499.00");
    expect(res.contextChanges).toEqual({
      status: "changed",
      previousScrapeAt: "2026-12-16T00:00:00Z",
      contentHash: "sha256-xyz",
      diff: "- $549.00\n+ $499.00",
      checks: { content: "changed", etag: "unchanged" },
    });
    expect(res.body).toContain("<title>Analog Synth</title>");
    expect(res.body).toContain('rel="canonical" href="https://shop.example.org/products/synth-1"');
    expect(res.body).toContain('hreflang="en-us"');
    expect(res.body).toContain('property="og:site_name" content="Synth Shop"');
    expect(res.body).toContain('property="product:price:amount" content="499.00"');
    expect(res.body).toContain('name="twitter:card" content="summary_large_image"');
    expect(res.body).toContain('type="application/ld+json"');
  });

  it("handles NOT_FOUND/WEBSITE_BLOCKED, XML/sitemap defaults, escalating routing, and deduplicates hydrated JSON-LD", async () => {
    const blockedContext = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            url: "https://shop.example.org/blocked",
            html: { requested: true, success: false, data: null, error_code: "WEBSITE_BLOCKED" },
            changes: { requested: true, success: false, data: null, error_code: "WEBSITE_BLOCKED" },
            metadata: {},
          }),
          { status: 200 }
        ),
    });

    const fallbackHttp = createHttpFetcher({
      fetchText: async (url) => ({
        status: 200,
        finalUrl: url,
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "<html><body>Recovered</body></html>",
        notModified: false,
      }),
    });

    const escalating = createEscalatingFetcher([blockedContext, fallbackHttp]);
    const escalated = await escalating.fetch({ url: "https://shop.example.org/blocked" });
    expect(escalated.status).toBe(200);
    expect(escalated.body).toContain("Recovered");

    // XML/sitemap URL disables markdown, changes, and mainContentOnly by default
    let sitemapPayload: Record<string, unknown> | null = null;
    const sitemapFetcher = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async (_url, init) => {
        sitemapPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            formats: { html: { data: '<?xml version="1.0"?><urlset></urlset>' } },
            metadata: { title: "Should not hydrate XML" },
          }),
          { status: 200 }
        );
      },
    });
    const smRes = await sitemapFetcher.fetch({ url: "https://shop.example.org/xmlsitemap.php" });
    expect(sitemapPayload).toMatchObject({
      formats: { html: true },
      sharedParams: { mainContentOnly: false },
    });
    expect((sitemapPayload as { changesParams?: unknown } | null)?.changesParams).toBeUndefined();
    expect(smRes.body).toBe('<?xml version="1.0"?><urlset></urlset>');

    // hydrateHtmlWithContextMetadata skips pretty-printed duplicate JSON-LD while injecting missing ones
    const existingHtml = `<html><head>
      <script type="application/ld+json">
        {
          "@type": "BreadcrumbList",
          "name": "Nav"
        }
      </script>
    </head><body><main>Hi</main></body></html>`;
    const hydrated = hydrateHtmlWithContextMetadata(existingHtml, {
      jsonLd: [
        { name: "Nav", "@type": "BreadcrumbList" }, // reversed key order -> still deduplicated
        { "@type": "Article", headline: "Recovered" },
      ],
    });
    expect(hydrated.match(/application\/ld\+json/g)).toHaveLength(2);
    expect(hydrated).toContain('"Article"');
  });

  it("escapes $-patterns in hydrateHtmlWithContextMetadata, deduplicates openGraph/additionalMeta, handles circular JSON-LD, and honors <a hreflang>", () => {
    const htmlWithHead =
      '<html><head><meta charset="utf-8" /></head><body><a hreflang="de" href="/de">DE</a><main>Shop</main></body></html>';
    const cyclic: Record<string, unknown> = { "@type": "Product" };
    cyclic.self = cyclic;

    const hydrated = hydrateHtmlWithContextMetadata(htmlWithHead, {
      title: "Budget $$ Synth",
      description: 'Currency symbol is "$"',
      alternates: [{ hreflang: "en-us", href: "https://shop.example.org/en" }],
      openGraph: {
        "og:title": "OG Title",
        image: "https://cdn.example.org/og.jpg",
      },
      additionalMeta: {
        "og:title": "Duplicate OG Title",
        "twitter:card": "summary",
      },
      image: "https://cdn.example.org/fallback.jpg",
      jsonLd: [
        { "@type": "Product", name: "Rock $'n Roll" },
        cyclic,
        [{ "@type": "Organization", name: "Acme" }],
      ],
    });

    // No $-pattern corruption: no stray </head> inside attributes, no injected <body> inside JSON-LD, $$ preserved
    expect(hydrated).toContain("<title>Budget $$ Synth</title>");
    expect(hydrated).toContain(
      '<meta name="description" content="Currency symbol is &quot;$&quot;" />'
    );
    expect(hydrated).toContain('{"@type":"Product","name":"Rock $\'n Roll"}');
    expect(hydrated.match(/<\/head>/gi)).toHaveLength(1);
    expect(hydrated.match(/<body\b/gi)).toHaveLength(1);
    // Body <a hreflang> does not suppress <link rel="alternate" hreflang>
    expect(hydrated).toContain(
      '<link rel="alternate" hreflang="en-us" href="https://shop.example.org/en" />'
    );
    // Deeply nested JSON-LD (> 40 levels) must not overflow stack, and body mentioning name="description" must not block <head> description hydration
    let deep: Record<string, unknown> = { "@type": "Thing", name: "leaf" };
    for (let i = 0; i < 45; i++) {
      deep = { "@type": "Thing", child: deep };
    }
    const bodyDescHtml =
      '<html><head><meta charset="utf-8" /></head><body><p>Set name="description" in HTML.</p></body></html>';
    const hydratedDeep = hydrateHtmlWithContextMetadata(bodyDescHtml, {
      description: "Recovered head description",
      jsonLd: [deep],
    });
    expect(hydratedDeep).toContain(
      '<meta name="description" content="Recovered head description" />'
    );
    expect(hydratedDeep).toContain('type="application/ld+json"');

    // No og:og:title and no duplicate og:title / og:image from additionalMeta or image
    expect(hydrated).not.toContain("og:og:");
    expect(hydrated.match(/property="og:title"/g)).toHaveLength(1);
    expect(hydrated).not.toContain("Duplicate OG Title");
    expect(hydrated.match(/property="og:image"/g)).toHaveLength(1);
    expect(hydrated).toContain("https://cdn.example.org/og.jpg");
    expect(hydrated).toContain('name="twitter:card" content="summary"');
    expect(hydrated).toContain('[{"@type":"Organization","name":"Acme"}]');
  });

  it("supports inline ContextDevScrapeRequest typing, markdown-only mode, unchanged status, maxBytes cap, NOT_FOUND, ContextDevApiError, statusCode+format failures, and XML query string safety", async () => {
    // 1. Missing API key throws
    const noKey = createContextDevFetcher({ apiKey: "   " });
    await expect(noKey.fetch({ url: "https://shop.example.org/" })).rejects.toThrow(
      /CONTEXT_DEV_API_KEY/
    );

    // 2. Markdown-only (includeHtml: false, includeMarkdown: true) returns markdown as body
    const mdOnly = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            formats: { markdown: { data: "# Just Markdown" } },
            metadata: { title: "Should Not Wrap In HTML" },
          }),
          { status: 200 }
        ),
    });
    const mdRes = await mdOnly.fetch({
      url: "https://shop.example.org/p/1",
      includeHtml: false,
      includeMarkdown: true,
      includeChanges: false,
    });
    expect(mdRes.body).toBe("# Just Markdown");
    expect(mdRes.contentType).toBe("text/markdown; charset=utf-8");

    // 3. Unchanged status with empty body returns empty body without HTML stub
    const unchanged = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            formats: { changes: { data: { status: "unchanged", contentHash: "h1" } } },
            metadata: { title: "Title" },
          }),
          { status: 200 }
        ),
    });
    const unchangedRes = await unchanged.fetch({ url: "https://shop.example.org/p/1" });
    expect(unchangedRes.body).toBe("");
    expect(unchangedRes.contextChanges?.status).toBe("unchanged");
    expect(unchangedRes.contentType).toBe("text/html; charset=utf-8");

    // 4. NOT_FOUND maps to 404
    const notFound = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            formats: {
              html: { success: false, error_code: "NOT_FOUND", message: "Missing" },
            },
          }),
          { status: 200 }
        ),
    });
    const notFoundRes = await notFound.fetch({ url: "https://shop.example.org/missing" });
    expect(notFoundRes.status).toBe(404);

    // 5. Non-2xx throws ContextDevApiError with status
    const httpErr = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () => new Response("Too many requests", { status: 429 }),
    });
    await expect(httpErr.fetch({ url: "https://shop.example.org/p/1" })).rejects.toMatchObject({
      name: ContextDevApiError.name,
      status: 429,
    });

    // 6. explicitStatusCode: 200 with format failure must NOT be swallowed
    const formatErr = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            formats: {
              changes: { success: false, error_code: "INTERNAL", message: "Changes broke" },
            },
            metadata: { statusCode: 200 },
          }),
          { status: 200 }
        ),
    });
    await expect(formatErr.fetch({ url: "https://shop.example.org/p/1" })).rejects.toThrow(
      /Context\.dev changes failed/
    );

    // 7. maxBytes cap rejects oversized Content-Length before parsing
    const capped = createContextDevFetcher({
      apiKey: "ctx_secret",
      maxBytes: 100,
      fetchFn: async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-length": String(10 * 1024 * 1024) },
        }),
    });
    await expect(capped.fetch({ url: "https://shop.example.org/big" })).rejects.toThrow(
      /exceeds cap/
    );

    // 8. Query string containing .xml must NOT trigger XML/sitemap mode
    let seenPayload: Record<string, unknown> | null = null;
    const queryXml = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async (_url, init) => {
        seenPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ formats: { html: { data: "<main>Page</main>" } } }), {
          status: 200,
        });
      },
    });
    await queryXml.fetch({ url: "https://shop.example.org/page?next=foo.xml" });
    expect(seenPayload).toMatchObject({
      formats: { html: true, markdown: true, changes: true },
      sharedParams: { mainContentOnly: true },
    });

    // 9. XML sitemap response returns application/xml contentType
    const xmlSitemap = createContextDevFetcher({
      apiKey: "ctx_secret",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            formats: { html: { data: '<?xml version="1.0"?><urlset></urlset>' } },
          }),
          { status: 200 }
        ),
    });
    const xmlRes = await xmlSitemap.fetch({ url: "https://shop.example.org/sitemap.xml" });
    expect(xmlRes.contentType).toBe("application/xml; charset=utf-8");
  });
});

describe("HTTP conditional GET safety utilities", () => {
  it("sanitizes ETag and Last-Modified headers safely", () => {
    expect(sanitizeHttpValidatorHeader('  "abc"  ')).toBe('"abc"');
    expect(sanitizeHttpValidatorHeader('"abc"\r\nX-Inject: 1')).toBeNull();
    expect(sanitizeHttpValidatorHeader("non-ascii-é")).toBeNull();
    expect(sanitizeHttpValidatorHeader("x".repeat(600))).toBeNull();

    expect(sanitizeEtagHeader('W/"v1-abc"')).toBe('W/"v1-abc"');
    expect(sanitizeEtagHeader("*")).toBeNull();

    expect(sanitizeLastModifiedHeader("Mon, 01 Dec 2026 00:00:00 GMT")).toBe(
      "Mon, 01 Dec 2026 00:00:00 GMT"
    );
    expect(sanitizeLastModifiedHeader("1234567890")).toBeNull();
    expect(sanitizeLastModifiedHeader("not a date")).toBeNull();
  });

  it("checks maxAge with clock skew guard, builds/strips conditional headers, and compares resource URLs", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    expect(isValidatorWithinMaxAge("2026-12-20T11:00:00Z", 2 * 3600_000, now)).toBe(true);
    expect(isValidatorWithinMaxAge("2026-12-20T09:00:00Z", 2 * 3600_000, now)).toBe(false);
    // Within 60s forward clock skew is allowed, beyond 60s is rejected
    expect(isValidatorWithinMaxAge(new Date(now + 30_000), 3600_000, now)).toBe(true);
    expect(isValidatorWithinMaxAge(new Date(now + 120_000), 3600_000, now)).toBe(false);

    expect(
      buildConditionalRequestHeaders({
        etag: '"e1"',
        lastModified: "Mon, 01 Dec 2026 00:00:00 GMT",
        validatedAt: "2026-12-20T11:30:00Z",
        maxAgeMs: 3600_000,
        nowMs: now,
      })
    ).toEqual({
      "If-None-Match": '"e1"',
      "If-Modified-Since": "Mon, 01 Dec 2026 00:00:00 GMT",
    });

    expect(
      buildConditionalRequestHeaders({
        etag: '"e1"',
        validatedAt: "2026-12-18T00:00:00Z",
        maxAgeMs: 3600_000,
        nowMs: now,
      })
    ).toBeUndefined();

    expect(
      stripConditionalRequestHeaders({
        "if-none-match": '"e1"',
        "If-Modified-Since": "Mon, 01 Dec 2026 00:00:00 GMT",
        Accept: "text/html",
      })
    ).toEqual({ Accept: "text/html" });
    expect(stripConditionalRequestHeaders({ "If-None-Match": '"e1"' })).toBeUndefined();

    expect(
      isSameConditionalResourceUrl(
        "http://www.example.org:80/products/synth/?b=2&a=1",
        "https://example.org:443/products/synth?a=1&b=2"
      )
    ).toBe(true);
    expect(
      isSameConditionalResourceUrl(
        "https://www.example.org/products/synth",
        "https://www.example.org/password"
      )
    ).toBe(false);
    expect(
      isSameConditionalResourceUrl(
        "https://www.example.org/products/synth",
        "https://eu.example.org/products/synth"
      )
    ).toBe(false);
  });
});

describe("wrapWithDailyBudget", () => {
  function makeOkFetcher(failOnUrls = new Set<string>()): Fetcher {
    return {
      capabilities: { browser: true },
      supportedTiers: ["context_dev"],
      async fetch(request) {
        if (failOnUrls.has(request.url)) {
          throw new Error(`Transient error for ${request.url}`);
        }
        return {
          status: 200,
          finalUrl: request.url,
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "ok",
          notModified: false,
          tierUsed: "context_dev",
        };
      },
    };
  }

  it("batches credit reservations, coalesces concurrent refills, and falls back to 1-credit boolean grants", async () => {
    let remaining = 7;
    const consumeCalls: Array<{ count: number; date: string }> = [];
    const store: DailyBudgetStore = {
      async consume(_service, _limit, count, date) {
        consumeCalls.push({ count, date });
        await new Promise((r) => setTimeout(r, 10));
        if (remaining >= count) {
          remaining -= count;
          return true;
        }
        return false;
      },
    };

    const guarded = wrapWithDailyBudget(makeOkFetcher(), {
      service: "context_dev",
      limit: 7,
      reserveChunkSize: 5,
      store,
      now: () => Date.parse("2026-12-20T10:00:00Z"),
    });

    // 5 concurrent calls should coalesce into a single store.consume(count=5) call
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => guarded.fetch({ url: `https://example.org/${i}` }))
    );
    expect(consumeCalls).toEqual([{ count: 5, date: "2026-12-20" }]);

    // Next 2 calls fail chunk=5 and fall back to count=1 twice
    await guarded.fetch({ url: "https://example.org/5" });
    await guarded.fetch({ url: "https://example.org/6" });
    expect(remaining).toBe(0);

    // 8th call throws DailyBudgetExhaustedError
    await expect(guarded.fetch({ url: "https://example.org/7" })).rejects.toBeInstanceOf(
      DailyBudgetExhaustedError
    );
  });

  it("supports numeric partial grants, refunds on error, and evicts stale credits on UTC date rollover", async () => {
    let clockMs = Date.parse("2026-12-20T23:59:00Z");
    const usedByKey = new Map<string, number>();
    const refunds: Array<{ service: string; count: number; date: string }> = [];

    const store: DailyBudgetStore = {
      async consume(service, limit, count, date) {
        const key = `${service}|${date}`;
        const used = usedByKey.get(key) ?? 0;
        const grant = Math.min(count, Math.max(0, limit - used));
        if (grant > 0) {
          usedByKey.set(key, used + grant);
        }
        return grant;
      },
      async refund(service, count, date) {
        const key = `${service}|${date}`;
        refunds.push({ service, count, date });
        usedByKey.set(key, Math.max(0, (usedByKey.get(key) ?? 0) - count));
      },
    };

    const guarded = wrapWithDailyBudget(makeOkFetcher(new Set(["https://example.org/fail"])), {
      service: "zyte",
      limit: 2,
      reserveChunkSize: 5,
      store,
      now: () => clockMs,
    });

    // Failing fetch refunds credit back to local pool so 2 succeeding fetches still pass
    await expect(guarded.fetch({ url: "https://example.org/fail" })).rejects.toThrow(/Transient/);
    await guarded.fetch({ url: "https://example.org/ok-1" });
    await guarded.fetch({ url: "https://example.org/ok-2" });
    await expect(guarded.fetch({ url: "https://example.org/ok-3" })).rejects.toBeInstanceOf(
      DailyBudgetExhaustedError
    );

    // Advance past UTC midnight -> fresh budget date
    clockMs = Date.parse("2026-12-21T00:01:00Z");
    const nextDayRes = await guarded.fetch({ url: "https://example.org/next-day" });
    expect(nextDayRes.status).toBe(200);
    expect(usedByKey.get("zyte|2026-12-21")).toBe(2);

    // reserveChunkSize: 1 refunds directly to backing store on error
    const unbatched = wrapWithDailyBudget(makeOkFetcher(new Set(["https://example.org/fail"])), {
      service: "zyte_direct",
      limit: 1,
      reserveChunkSize: 1,
      store,
      now: () => clockMs,
    });
    await expect(unbatched.fetch({ url: "https://example.org/fail" })).rejects.toThrow(/Transient/);
    expect(refunds).toEqual([{ service: "zyte_direct", count: 1, date: "2026-12-21" }]);
  });

  it("shares cacheScopeKey across store instances, honors shouldRefundOnError: false, refunds to store on UTC rollover, and serializes last-credit contention", async () => {
    let clockMs = Date.parse("2026-12-22T23:59:50Z");
    const used = new Map<string, number>();
    const storeRefunds: Array<{ service: string; count: number; date: string }> = [];
    let consumeCalls = 0;

    const makeStore = (): DailyBudgetStore => ({
      async consume(service, limit, count, date) {
        consumeCalls += 1;
        await new Promise((r) => setTimeout(r, 5));
        const key = `${service}|${date}`;
        const cur = used.get(key) ?? 0;
        const grant = Math.min(count, Math.max(0, limit - cur));
        if (grant > 0) used.set(key, cur + grant);
        return grant;
      },
      async refund(service, count, date) {
        storeRefunds.push({ service, count, date });
        const key = `${service}|${date}`;
        used.set(key, Math.max(0, (used.get(key) ?? 0) - count));
      },
    });

    // Two distinct store objects sharing cacheScopeKey reuse the same local pool
    const scopeKey = `test-scope-${Date.now()}`;
    const g1 = wrapWithDailyBudget(makeOkFetcher(), {
      service: "ctx",
      limit: 5,
      reserveChunkSize: 4,
      cacheScopeKey: scopeKey,
      store: makeStore(),
      now: () => clockMs,
    });
    const g2 = wrapWithDailyBudget(makeOkFetcher(), {
      service: "ctx",
      limit: 5,
      reserveChunkSize: 4,
      cacheScopeKey: scopeKey,
      store: makeStore(),
      now: () => clockMs,
    });

    await g1.fetch({ url: "https://example.org/a" });
    await g2.fetch({ url: "https://example.org/b" });
    expect(consumeCalls).toBe(1);

    // shouldRefundOnError: () => false keeps the credit consumed
    const nonRefund = wrapWithDailyBudget(makeOkFetcher(new Set(["https://example.org/fail"])), {
      service: "strict",
      limit: 1,
      reserveChunkSize: 1,
      store: makeStore(),
      shouldRefundOnError: () => false,
      now: () => clockMs,
    });
    await expect(nonRefund.fetch({ url: "https://example.org/fail" })).rejects.toThrow(/Transient/);
    await expect(nonRefund.fetch({ url: "https://example.org/ok" })).rejects.toBeInstanceOf(
      DailyBudgetExhaustedError
    );
    expect(storeRefunds).toEqual([]);

    // UTC rollover occurring during an in-flight failing call refunds to backing store for the reserved date
    const slowFailFetcher: Fetcher = {
      async fetch() {
        clockMs = Date.parse("2026-12-23T00:00:10Z");
        throw new Error("Boom after midnight");
      },
    };
    const rolloverGuarded = wrapWithDailyBudget(slowFailFetcher, {
      service: "rollover",
      limit: 5,
      reserveChunkSize: 5,
      store: makeStore(),
      now: () => clockMs,
    });
    await expect(rolloverGuarded.fetch({ url: "https://example.org/slow" })).rejects.toThrow(
      /Boom after midnight/
    );
    expect(storeRefunds).toEqual([{ service: "rollover", count: 1, date: "2026-12-22" }]);

    // Concurrent callers competing for the last 1 credit: exactly one succeeds
    const lastCreditGuarded = wrapWithDailyBudget(makeOkFetcher(), {
      service: "last_one",
      limit: 1,
      reserveChunkSize: 5,
      store: makeStore(),
      now: () => clockMs,
    });
    const outcomes = await Promise.allSettled([
      lastCreditGuarded.fetch({ url: "https://example.org/1" }),
      lastCreditGuarded.fetch({ url: "https://example.org/2" }),
      lastCreditGuarded.fetch({ url: "https://example.org/3" }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(
      outcomes.filter(
        (o) => o.status === "rejected" && o.reason instanceof DailyBudgetExhaustedError
      )
    ).toHaveLength(2);
  });
});

describe("Charset decoding, response headers, Retry-After, WAF classifier, soft-404, and sticky escalation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decodes BOM, Content-Type charsets, HTML/XML meta charsets, and falls back safely on invalid labels", async () => {
    expect(parseCharsetFromContentType("text/html; charset=ISO-8859-1")).toBe("iso-8859-1");
    expect(parseCharsetFromContentType('text/html; charset="shift_jis"')).toBe("shift_jis");
    expect(parseCharsetFromContentType("application/json")).toBeNull();

    // windows-1252 / iso-8859-1 bytes: "Café €"
    const win1252 = new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80]);
    expect(decodeResponseBytes(win1252, "text/html; charset=iso-8859-1")).toBe("Café €");

    // UTF-8 BOM overrides Content-Type
    const bomUtf8 = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
    expect(decodeResponseBytes(bomUtf8, "text/html; charset=iso-8859-1")).toBe("ok");

    // HTML <meta charset> sniffing
    const htmlMeta = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="iso-8859-1">'),
      0x4b,
      0xf6,
      0x6c,
      0x6e,
    ]);
    expect(decodeResponseBytes(htmlMeta, "text/html")).toBe('<meta charset="iso-8859-1">Köln');

    // XML declaration sniffing
    const xmlDecl = new Uint8Array([
      ...new TextEncoder().encode('<?xml version="1.0" encoding="iso-8859-1"?><r>'),
      0x43,
      0x61,
      0x66,
      0xe9,
      ...new TextEncoder().encode("</r>"),
    ]);
    expect(decodeResponseBytes(xmlDecl, "application/xml")).toBe(
      '<?xml version="1.0" encoding="iso-8859-1"?><r>Café</r>'
    );

    // Invalid charset falls back to UTF-8 (or sniffed <meta charset> when available)
    expect(
      decodeResponseBytes(new TextEncoder().encode("utf8-ok"), "text/plain; charset=not-real")
    ).toBe("utf8-ok");
    const bogusHeaderMetaBytes = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="iso-8859-1">'),
      0x4b,
      0xf6,
      0x6c,
      0x6e,
    ]);
    expect(decodeResponseBytes(bogusHeaderMetaBytes, "text/html; charset=bogus-enc")).toBe(
      '<meta charset="iso-8859-1">Köln'
    );
    const spacedEquivBytes = new Uint8Array([
      ...new TextEncoder().encode(
        '<meta http-equiv="Content-Type" content="text/html; charset = iso-8859-1">'
      ),
      0x43,
      0x61,
      0x66,
      0xe9,
    ]);
    expect(decodeResponseBytes(spacedEquivBytes, "text/html")).toBe(
      '<meta http-equiv="Content-Type" content="text/html; charset = iso-8859-1">Café'
    );

    // fetchTextCapped captures allowlisted headers and decodes charset from Content-Type
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(win1252, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=iso-8859-1",
            "cf-ray": "abc123-EWR",
            "retry-after": "15",
            "x-unrelated": "drop-me",
          },
        })
      )
    );
    const fetched = await fetchTextCapped("https://legacy.example.de/item");
    expect(fetched.body).toBe("Café €");
    expect(fetched.responseHeaders).toEqual({
      "cf-ray": "abc123-EWR",
      "retry-after": "15",
    });

    // Zyte HTTP mode captures responseHeaders, decompresses deflate, and decodes iso-8859-1
    const deflated = await new Response(
      new Blob([win1252]).stream().pipeThrough(new CompressionStream("deflate"))
    ).arrayBuffer();
    const zyte = createZyteFetcher({
      apiKey: "secret",
      fetchFn: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            url: "https://legacy.example.de/deflated",
            statusCode: 200,
            httpResponseHeaders: [
              { name: "Content-Type", value: "text/html; charset=iso-8859-1" },
              { name: "Content-Encoding", value: "deflate" },
              { name: "X-Vercel-Mitigated", value: "challenge" },
            ],
            httpResponseBody: Buffer.from(deflated).toString("base64"),
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      ) as unknown as typeof fetch,
    });
    const zyteRes = await zyte.fetch({ url: "https://legacy.example.de/deflated" });
    expect(zyteRes.body).toBe("Café €");
    expect(zyteRes.responseHeaders).toEqual({ "x-vercel-mitigated": "challenge" });

    // Zyte Content-Encoding: deflate with plaintext or 0-byte body must NOT throw
    const zytePlainDeflate = createZyteFetcher({
      apiKey: "secret",
      fetchFn: vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              url: "https://legacy.example.de/plain-deflate",
              statusCode: 200,
              httpResponseHeaders: [
                { name: "Content-Type", value: "text/html" },
                { name: "Content-Encoding", value: "deflate" },
              ],
              httpResponseBody: Buffer.from("<html>plain</html>").toString("base64"),
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              url: "https://legacy.example.de/empty-deflate",
              statusCode: 204,
              httpResponseHeaders: [{ name: "Content-Encoding", value: "deflate" }],
              httpResponseBody: "",
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        ) as unknown as typeof fetch,
    });
    expect(
      (await zytePlainDeflate.fetch({ url: "https://legacy.example.de/plain-deflate" })).body
    ).toBe("<html>plain</html>");
    expect(
      (await zytePlainDeflate.fetch({ url: "https://legacy.example.de/empty-deflate" })).body
    ).toBe("");

    // extractCapturedResponseHeaders ignores empty inputs
    expect(extractCapturedResponseHeaders(null)).toBeUndefined();
    expect(extractCapturedResponseHeaders({ "x-other": "ignored" })).toBeUndefined();
  });

  it("parses Retry-After seconds and HTTP-dates safely", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    expect(parseRetryAfterMs("30", now)).toBe(30_000);
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("120", now, 60_000)).toBe(60_000);
    expect(parseRetryAfterMs("Sun, 20 Dec 2026 12:01:30 GMT", now)).toBe(90_000);
    expect(parseRetryAfterMs("Sun, 20 Dec 2026 11:59:00 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("-5", now)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });

  it("classifies WAF headers, extended vendors, PoW gates, waiting rooms, meta-refresh, content-type mismatch, and redirect-block paths", () => {
    const makeRes = (overrides: Partial<FetchResponse>): FetchResponse => ({
      status: 200,
      finalUrl: "https://shop.example.org/products/synth",
      etag: null,
      lastModified: null,
      contentType: "text/html; charset=utf-8",
      body: "",
      notModified: false,
      tierUsed: "http",
      ...overrides,
    });

    // Header-based classifications (including HTTP 200/202)
    expect(
      classifyBlockResponse(makeRes({ responseHeaders: { "cf-mitigated": "challenge" } }))
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "cloudflare" });

    expect(
      classifyBlockResponse(
        makeRes({ status: 202, responseHeaders: { "x-amzn-waf-action": "challenge" } })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "aws_waf" });

    expect(
      classifyBlockResponse(
        makeRes({ status: 202, responseHeaders: { "x-amzn-waf-action": "captcha" } })
      )
    ).toMatchObject({ blocked: true, category: "captcha", vendor: "aws_waf" });

    expect(
      classifyBlockResponse(makeRes({ responseHeaders: { "x-vercel-mitigated": "deny" } }))
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "vercel" });

    expect(
      classifyBlockResponse(makeRes({ responseHeaders: { "x-sg-captcha": "1" } }))
    ).toMatchObject({ blocked: true, category: "captcha", vendor: "siteground" });

    expect(classifyBlockResponse(makeRes({ responseHeaders: { "x-dd-b": "1" } }))).toMatchObject({
      blocked: true,
      category: "captcha",
      vendor: "datadome",
    });

    expect(
      classifyBlockResponse(makeRes({ responseHeaders: { "x-sucuri-block": "SEC123" } }))
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "sucuri" });

    expect(
      classifyBlockResponse(makeRes({ responseHeaders: { "x-px-blocked": "1" } }))
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "perimeterx" });

    // Body-based vendor signatures
    expect(
      classifyBlockResponse(
        makeRes({ body: '<script src="https://abc.edge.sdk.awswaf.com/challenge.js"></script>' })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "aws_waf" });

    expect(
      classifyBlockResponse(
        makeRes({ body: '<iframe src="/_Incapsula_Resource?SWUDNSAI=31"></iframe>' })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "imperva" });

    expect(
      classifyBlockResponse(
        makeRes({ body: "<html><head><title>Vercel Security Checkpoint</title></head></html>" })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "vercel" });

    // Wordfence footer past 16 KB
    expect(
      classifyBlockResponse(
        makeRes({
          body: `${" ".repeat(17_000)}<footer>Generated by Wordfence at Sun, 20 Dec 2026</footer>`,
        })
      )
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "wordfence" });

    expect(
      classifyBlockResponse(
        makeRes({ body: '<script src="/.well-known/sgcaptcha/check.js"></script>' })
      )
    ).toMatchObject({ blocked: true, category: "captcha", vendor: "siteground" });

    expect(
      classifyBlockResponse(
        makeRes({ body: "<html><body>You have been blocked by Imunify360</body></html>" })
      )
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "imunify360" });

    expect(
      classifyBlockResponse(makeRes({ body: '<div id="anubis_challenge"></div>' }))
    ).toMatchObject({
      blocked: true,
      category: "pow_gate",
      vendor: "anubis",
      escalatable: false,
    });

    expect(
      classifyBlockResponse(
        makeRes({ body: '<script src="https://check.ddos-guard.net/check.js"></script>' })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "ddos_guard" });

    expect(
      classifyBlockResponse(
        makeRes({
          status: 429,
          body: '<script src="/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39/ips.js"></script>',
        })
      )
    ).toMatchObject({ blocked: true, category: "js_challenge", vendor: "kasada" });

    expect(
      classifyBlockResponse(makeRes({ finalUrl: "https://store.queue-it.net/?c=store&e=drop" }))
    ).toMatchObject({
      blocked: true,
      category: "waiting_room",
      vendor: "queue_it",
      escalatable: false,
    });

    expect(
      classifyBlockResponse(
        makeRes({
          body: '<div class="cf-error-details">Error 1015 You are being rate limited</div>',
        })
      )
    ).toMatchObject({ blocked: true, category: "rate_limit", vendor: "cloudflare" });

    expect(
      classifyBlockResponse(
        makeRes({ body: '<div class="cf-error-details">Error 1020 Access denied</div>' })
      )
    ).toMatchObject({ blocked: true, category: "waf_block", vendor: "cloudflare" });

    // Non-escalatable 401/451 vs escalatable 406
    expect(classifyBlockResponse(makeRes({ status: 401 }))).toMatchObject({
      blocked: true,
      category: "auth_required",
      escalatable: false,
    });
    expect(classifyBlockResponse(makeRes({ status: 451 }))).toMatchObject({
      blocked: true,
      category: "geo_block",
      escalatable: false,
    });
    expect(classifyBlockResponse(makeRes({ status: 406 }))).toMatchObject({
      blocked: true,
      category: "waf_block",
      escalatable: true,
    });

    // Meta-refresh challenge redirect (including nested opposite quotes)
    expect(
      classifyBlockResponse(
        makeRes({
          body: '<html><head><meta http-equiv="refresh" content="0;url=/bot-check?token=abc" /></head></html>',
        })
      )
    ).toMatchObject({
      blocked: true,
      category: "js_challenge",
      signals: ["meta_refresh_challenge"],
    });
    expect(
      classifyBlockResponse(
        makeRes({
          body: `<html><head><meta http-equiv="refresh" content="0;url='/challenge?t=1'" /></head></html>`,
        })
      )
    ).toMatchObject({
      blocked: true,
      category: "js_challenge",
      signals: ["meta_refresh_challenge"],
    });

    // Content-Type mismatch (expected JSON, received HTML)
    expect(
      classifyBlockResponse(makeRes({ body: "<html><body>Not JSON</body></html>" }), {
        expectedContentType: "json",
      })
    ).toMatchObject({ blocked: true, category: "waf_block", signals: ["content_type_mismatch"] });

    // Redirect to /blocked path
    expect(
      classifyBlockResponse(makeRes({ finalUrl: "https://shop.example.org/blocked" }), {
        requestedUrl: "https://shop.example.org/products/synth",
      })
    ).toMatchObject({ blocked: true, category: "waf_block", signals: ["redirect_block_path"] });

    // Negatives: no false positives on normal 202, long blog post, passive DataDome + reCAPTCHA, or product with Turnstile
    expect(classifyBlockResponse(makeRes({ status: 202, body: "Accepted" })).blocked).toBe(false);
    expect(
      classifyBlockResponse(
        makeRes({
          body: `<html><head><title>Access Denied</title></head><body><p>${"Security article word ".repeat(150)}</p></body></html>`,
        })
      ).blocked
    ).toBe(false);
    expect(
      classifyBlockResponse(
        makeRes({
          body: '<html><head><script src="https://js.datadome.co/tags.js"></script><script src="https://www.google.com/recaptcha/api.js"></script></head><body><h1>Synth Shop</h1></body></html>',
        })
      ).blocked
    ).toBe(false);
    // Passive DataDome + unrelated promo-interstitial class must NOT false-positive
    expect(
      classifyBlockResponse(
        makeRes({
          body: '<html><head><script src="https://js.datadome.co/tags.js"></script></head><body><div class="promo-interstitial">Sale!</div></body></html>',
        })
      ).blocked
    ).toBe(false);
    // Shopify script-locale lockout /zh-hans/password
    expect(
      classifyBlockResponse(
        makeRes({
          finalUrl: "https://closed-shop.myshopify.com/zh-hans/password",
          body: "<html><body>Opening soon</body></html>",
        })
      )
    ).toMatchObject({
      blocked: true,
      category: "storefront_lockout",
      vendor: "shopify",
      escalatable: false,
    });
    expect(
      classifyBlockResponse(
        makeRes({
          body: '<html><head><title>Access Denied</title><script type="application/ld+json">{"@type":"Product","name":"Access Denied LP"}</script></head><body><h1>Access Denied LP</h1></body></html>',
        })
      ).blocked
    ).toBe(false);
  });

  it("detects HTTP 404/410, homepage/catalog redirects, and soft-404 HTML without false positives", () => {
    const makeRes = (overrides: Partial<FetchResponse>): FetchResponse => ({
      status: 200,
      finalUrl: "https://shop.example.org/products/synth",
      etag: null,
      lastModified: null,
      contentType: "text/html; charset=utf-8",
      body: "<html><head><title>Synth</title></head><body><p>Available</p></body></html>",
      notModified: false,
      tierUsed: "http",
      ...overrides,
    });

    expect(isSoftNotFoundResponse(makeRes({ status: 404 }))).toBe(true);
    expect(isSoftNotFoundResponse(makeRes({ status: 410 }))).toBe(true);

    expect(
      isSoftNotFoundResponse(makeRes({ finalUrl: "https://shop.example.org/" }), {
        requestedUrl: "https://shop.example.org/products/discontinued",
      })
    ).toBe(true);
    expect(
      isSoftNotFoundResponse(makeRes({ finalUrl: "https://shop.example.org/collections/all" }), {
        requestedUrl: "https://shop.example.org/products/discontinued",
      })
    ).toBe(true);
    expect(
      isSoftNotFoundResponse(makeRes({ finalUrl: "https://shop.example.org/404" }), {
        requestedUrl: "https://shop.example.org/products/discontinued",
      })
    ).toBe(true);

    // Non-soft-404 redirects: root -> locale root, query-routed URL
    expect(
      isSoftNotFoundResponse(makeRes({ finalUrl: "https://shop.example.org/en/" }), {
        requestedUrl: "https://shop.example.org/",
      })
    ).toBe(false);
    expect(
      isSoftNotFoundResponse(makeRes({ finalUrl: "https://shop.example.org/?p=42" }), {
        requestedUrl: "https://shop.example.org/?p=42",
      })
    ).toBe(false);

    // Soft-404 HTML title & short H1 (including HTML entities)
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: "<html><head><title>404 - Page Not Found</title></head><body></body></html>",
        })
      )
    ).toBe(true);
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: "<html><head><title>404 &ndash; Page Not Found</title></head><body></body></html>",
        })
      )
    ).toBe(true);
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: "<html><head><title>Shop</title></head><body><h1>Product Not Found</h1></body></html>",
        })
      )
    ).toBe(true);
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: "<html><head><title>Shop</title></head><body><h1>404 &#8211; Not Found</h1></body></html>",
        })
      )
    ).toBe(true);

    // Negatives: product with JSON-LD (including multi-type array ["Thing", "Product"]), WAF 403 block, Shopify /password lockout
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: '<html><head><title>404 Synth LP</title><script type="application/ld+json">{"@type":"Product","name":"404 Synth LP"}</script></head><body><h1>404 Synth LP</h1></body></html>',
        })
      )
    ).toBe(false);
    expect(
      isSoftNotFoundResponse(
        makeRes({
          body: '<html><head><title>404 Synth LP</title><script type="application/ld+json">{"@type":["Thing","Product"],"name":"404 Synth LP"}</script></head><body><h1>404 Synth LP</h1></body></html>',
        })
      )
    ).toBe(false);
    expect(isSoftNotFoundResponse(makeRes({ status: 403 }))).toBe(false);
    expect(
      isSoftNotFoundResponse(
        makeRes({
          finalUrl: "https://closed.myshopify.com/password",
          body: '<form action="/password"><input type="hidden" name="form_type" value="storefront_password" /></form>',
        })
      )
    ).toBe(false);
  });

  it("supports escalateOnRateLimit: false and sticky escalation hints with TTL, LRU, and canEscalate fallback", async () => {
    // 1. escalateOnRateLimit: false skips escalation on 429 while still escalating on 403
    const tier0RateLimit: Fetcher = {
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          status: 429,
          finalUrl: "https://rl.example.org/1",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Too many requests",
          notModified: false,
          tierUsed: "http",
          responseHeaders: { "retry-after": "30" },
        })
        .mockResolvedValueOnce({
          status: 403,
          finalUrl: "https://rl.example.org/2",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Forbidden",
          notModified: false,
          tierUsed: "http",
        }),
    };
    const tier1Ok: Fetcher = {
      capabilities: { browser: true },
      fetch: vi.fn().mockImplementation(async (req) => ({
        status: 200,
        finalUrl: req.url,
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "ok",
        notModified: false,
        tierUsed: "zyte_browser" as const,
      })),
    };
    const noRlEsc = createEscalatingFetcher([tier0RateLimit, tier1Ok], {
      escalateOnRateLimit: false,
    });
    const rlRes = await noRlEsc.fetch({ url: "https://rl.example.org/1" });
    expect(rlRes.status).toBe(429);
    expect(tier1Ok.fetch).not.toHaveBeenCalled();

    const blockedRes = await noRlEsc.fetch({ url: "https://rl.example.org/2" });
    expect(blockedRes.status).toBe(200);
    expect(tier1Ok.fetch).toHaveBeenCalledTimes(1);

    // 2. Sticky escalation hints skip tier 0, respect TTL/LRU, and fall back when canEscalate denies
    let clockMs = Date.parse("2026-12-20T12:00:00Z");
    const hintStore = createMemoryEscalationHintStore({ maxEntries: 2, now: () => clockMs });
    hintStore.setPreferredTierIndex("a.example.org", 1, 60_000);
    hintStore.setPreferredTierIndex("b.example.org", 1, 60_000);
    expect(hintStore.getPreferredTierIndex("a.example.org")).toBe(1); // refresh LRU
    hintStore.setPreferredTierIndex("c.example.org", 1, 60_000); // evicts b.example.org
    expect(hintStore.getPreferredTierIndex("b.example.org")).toBeNull();

    const stickyHttp: Fetcher = {
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          status: 403,
          finalUrl: "https://waf.example.org/p/1",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Blocked",
          notModified: false,
          tierUsed: "http",
        })
        .mockResolvedValueOnce({
          status: 200,
          finalUrl: "https://waf.example.org/p/3",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Recovered after TTL",
          notModified: false,
          tierUsed: "http",
        })
        .mockResolvedValueOnce({
          status: 200,
          finalUrl: "https://waf.example.org/p/4",
          etag: null,
          lastModified: null,
          contentType: "text/html",
          body: "Fallback when canEscalate denies",
          notModified: false,
          tierUsed: "http",
        }),
    };
    const stickyBrowser: Fetcher = {
      capabilities: { browser: true },
      fetch: vi.fn().mockImplementation(async (req) => ({
        status: 200,
        finalUrl: req.url,
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "rendered",
        notModified: false,
        tierUsed: "zyte_browser" as const,
      })),
    };
    let allowPaid = true;
    const stickyEsc = createEscalatingFetcher([stickyHttp, stickyBrowser], {
      escalationHintStore: hintStore,
      escalationHintTtlMs: 30_000,
      canEscalate: () => allowPaid,
    });

    // First call hits HTTP (403) -> escalates to browser -> stores hint
    await stickyEsc.fetch({ url: "https://waf.example.org/p/1" });
    expect(stickyHttp.fetch).toHaveBeenCalledTimes(1);
    expect(stickyBrowser.fetch).toHaveBeenCalledTimes(1);

    // Second call skips HTTP completely
    await stickyEsc.fetch({ url: "https://waf.example.org/p/2" });
    expect(stickyHttp.fetch).toHaveBeenCalledTimes(1);
    expect(stickyBrowser.fetch).toHaveBeenCalledTimes(2);

    // Third call after TTL expiry retries HTTP
    clockMs += 31_000;
    const afterTtl = await stickyEsc.fetch({ url: "https://waf.example.org/p/3" });
    expect(afterTtl.body).toBe("Recovered after TTL");
    expect(stickyHttp.fetch).toHaveBeenCalledTimes(2);

    // When canEscalate denies hinted tier, falls back cleanly to Tier 0 and only calls canEscalate once for that denied tier
    const canEscalateSpy = vi.fn(() => allowPaid);
    const stickyDeniedEsc = createEscalatingFetcher([stickyHttp, stickyBrowser], {
      escalationHintStore: hintStore,
      escalationHintTtlMs: 30_000,
      canEscalate: canEscalateSpy,
    });
    hintStore.setPreferredTierIndex("waf.example.org", 1, 60_000);
    allowPaid = false;
    const fallbackRes = await stickyDeniedEsc.fetch({ url: "https://waf.example.org/p/4" });
    expect(fallbackRes.body).toBe("Fallback when canEscalate denies");
    expect(stickyHttp.fetch).toHaveBeenCalledTimes(3);
    expect(canEscalateSpy).toHaveBeenCalledTimes(1);

    // Same denied-tier dedup when Tier 0 returns 403
    const denied403Http: Fetcher = {
      fetch: vi.fn().mockResolvedValue({
        status: 403,
        finalUrl: "https://denied.example.org/p/1",
        etag: null,
        lastModified: null,
        contentType: "text/html",
        body: "Blocked",
        notModified: false,
        tierUsed: "http",
      }),
    };
    const denied403Spy = vi.fn(() => false);
    hintStore.setPreferredTierIndex("denied.example.org", 1, 60_000);
    const denied403Esc = createEscalatingFetcher([denied403Http, stickyBrowser], {
      escalationHintStore: hintStore,
      escalationHintTtlMs: 30_000,
      canEscalate: denied403Spy,
    });
    const denied403Res = await denied403Esc.fetch({ url: "https://denied.example.org/p/1" });
    expect(denied403Res.status).toBe(403);
    expect(denied403Spy).toHaveBeenCalledTimes(1);

    // Transient Tier 0 network error must NOT poison escalation hint store
    const errHost = "flaky.example.org";
    const errEsc = createEscalatingFetcher(
      [{ fetch: vi.fn().mockRejectedValue(new Error("ECONNRESET")) }, stickyBrowser],
      { escalationHintStore: hintStore, escalationHintTtlMs: 30_000 }
    );
    await errEsc.fetch({ url: `https://${errHost}/p/1` });
    expect(hintStore.getPreferredTierIndex(errHost)).toBeNull();
  });
});
