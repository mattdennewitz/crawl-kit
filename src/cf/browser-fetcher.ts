import type { FetchRequest, FetchResponse, Fetcher } from "../core/fetch/fetcher.js";
import { assertSafeUrl, readStreamCapped } from "../core/fetch/ssrf.js";

export interface CfBrowserGotoOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
  timeout?: number;
}

export interface CfBrowserFetcherConfig {
  accountId?: string;
  apiToken?: string;
  endpoint?: string;
  timeoutMs?: number;
  maxBytes?: number;
  gotoOptions?: CfBrowserGotoOptions;
  rejectResourceTypes?: string[];
  fetchFn?: typeof fetch;
}

interface CfBrowserContentJson {
  success?: boolean;
  result?: string;
  statusCode?: number;
  finalUrl?: string;
  url?: string;
  errors?: unknown[];
}

const TEXT_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

/**
 * Creates a fetcher backed by Cloudflare Browser Rendering REST API (`/content`).
 */
export function createCfBrowserFetcher(config: CfBrowserFetcherConfig): Fetcher {
  const trimmedEndpoint = config.endpoint?.trim();
  const trimmedAccountId = config.accountId?.trim();
  const trimmedApiToken = config.apiToken?.trim();

  if (!trimmedEndpoint && trimmedAccountId && !trimmedApiToken) {
    throw new Error("createCfBrowserFetcher requires `apiToken` when using `accountId`");
  }

  const endpoint =
    trimmedEndpoint ||
    (trimmedAccountId
      ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(trimmedAccountId)}/browser-rendering/content`
      : null);

  if (!endpoint) {
    throw new Error("createCfBrowserFetcher requires either `endpoint` or `accountId`");
  }

  const fetchFn = config.fetchFn ?? fetch;
  const gotoOptions: CfBrowserGotoOptions = config.gotoOptions ?? { waitUntil: "networkidle2" };

  return {
    capabilities: {
      browser: true,
      networkCapture: false,
      productExtraction: false,
    },
    supportedTiers: ["cf_browser"],
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      const safeUrl = assertSafeUrl(request.url).toString();
      const timeoutMs = request.timeoutMs ?? config.timeoutMs ?? 30_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
      }
      const maxBytes = request.maxBytes ?? config.maxBytes;
      if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
        throw new Error(`Invalid maxBytes: ${maxBytes}`);
      }

      const effectiveGotoOptions: CfBrowserGotoOptions = {
        ...gotoOptions,
        timeout:
          gotoOptions.timeout !== undefined &&
          Number.isFinite(gotoOptions.timeout) &&
          gotoOptions.timeout > 0
            ? Math.min(gotoOptions.timeout, timeoutMs)
            : timeoutMs,
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (trimmedApiToken) {
        headers.Authorization = `Bearer ${trimmedApiToken}`;
      }

      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          signal: controller.signal,
          headers,
          body: JSON.stringify({
            url: safeUrl,
            gotoOptions: effectiveGotoOptions,
            ...(config.rejectResourceTypes
              ? { rejectResourceTypes: config.rejectResourceTypes }
              : {}),
          }),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Cloudflare Browser Rendering HTTP ${res.status}: ${text.slice(0, 300)}`);
        }

        const contentType = res.headers.get("content-type") ?? "";
        let body = "";
        let status = 200;
        let finalUrl = safeUrl;

        if (contentType.toLowerCase().includes("application/json")) {
          let rawParsed: unknown;
          if (maxBytes !== undefined) {
            const jsonEnvelopeCap = Math.max(maxBytes * 6 + 65_536, maxBytes + 65_536);
            const contentLengthHeader = res.headers.get("content-length");
            if (contentLengthHeader && Number(contentLengthHeader) > jsonEnvelopeCap) {
              await res.body?.cancel().catch(() => {});
              throw new Error(
                `Response Content-Length (${contentLengthHeader}) exceeds cap (${jsonEnvelopeCap})`
              );
            }
            if (res.body) {
              const jsonBytes = await readStreamCapped(
                res.body,
                jsonEnvelopeCap,
                controller.signal,
                timeoutMs
              );
              rawParsed = JSON.parse(UTF8_DECODER.decode(jsonBytes));
            } else {
              rawParsed = await res.json();
            }
          } else {
            rawParsed = await res.json();
          }
          if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
            throw new Error("Cloudflare Browser Rendering returned unexpected JSON payload");
          }
          const parsed = rawParsed as CfBrowserContentJson;
          if (parsed.success === false) {
            const msg = Array.isArray(parsed.errors)
              ? parsed.errors
                  .map((e) =>
                    e &&
                    typeof e === "object" &&
                    typeof (e as { message?: unknown }).message === "string"
                      ? (e as { message: string }).message
                      : ""
                  )
                  .filter(Boolean)
                  .join("; ")
              : "";
            throw new Error(`Cloudflare Browser Rendering failed: ${msg || "unknown error"}`);
          }
          body = typeof parsed.result === "string" ? parsed.result : "";
          if (maxBytes !== undefined && TEXT_ENCODER.encode(body).byteLength > maxBytes) {
            throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
          }
          if (typeof parsed.statusCode === "number") {
            status = parsed.statusCode;
          }
          const candidateUrl = parsed.finalUrl ?? parsed.url;
          if (typeof candidateUrl === "string" && candidateUrl.length > 0) {
            try {
              finalUrl = assertSafeUrl(candidateUrl).toString();
            } catch {
              finalUrl = safeUrl;
            }
          }
        } else {
          if (maxBytes !== undefined) {
            const contentLengthHeader = res.headers.get("content-length");
            if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
              await res.body?.cancel().catch(() => {});
              throw new Error(
                `Response Content-Length (${contentLengthHeader}) exceeds cap (${maxBytes})`
              );
            }
            if (res.body) {
              const bytes = await readStreamCapped(
                res.body,
                maxBytes,
                controller.signal,
                timeoutMs
              );
              body = UTF8_DECODER.decode(bytes);
            } else {
              body = await res.text();
              if (TEXT_ENCODER.encode(body).byteLength > maxBytes) {
                throw new Error(`Response body exceeded ${maxBytes} bytes cap`);
              }
            }
          } else {
            body = await res.text();
          }
        }

        return {
          status,
          finalUrl,
          etag: null,
          lastModified: null,
          contentType: "text/html; charset=utf-8",
          body,
          notModified: status === 304,
          tierUsed: "cf_browser",
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
