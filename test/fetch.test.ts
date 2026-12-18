import { afterEach, describe, expect, it, vi } from "vitest";
import { createCfBrowserFetcher } from "../src/cf/browser-fetcher.js";
import {
  assertSafeUrl,
  createEscalatingFetcher,
  createHttpFetcher,
  createZyteFetcher,
  fetchTextCapped,
  isChallengeOrBlockedResponse,
} from "../src/core/fetch/index.js";
import {
  extractSubstackPostSlug,
  fetchSubstackArchivePage,
  fetchSubstackPost,
  fetchSubstackPostByUrl,
} from "../src/core/parse/substack-api.js";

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
});
