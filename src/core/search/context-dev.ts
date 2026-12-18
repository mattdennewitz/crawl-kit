export interface ContextDevSearchResult {
  title: string;
  url: string;
  description?: string;
  relevance?: string;
}

export interface ContextDevSearchResponse {
  results: ContextDevSearchResult[];
  query?: string;
  cache_metadata?: {
    status?: string;
    age_ms?: number;
  };
  key_metadata?: {
    credits_consumed?: number;
    credits_remaining?: number;
  };
  request_id?: string;
}

export class ContextDevApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "ContextDevApiError";
  }
}

export interface ContextDevSearchOptions {
  includeDomains?: string[] | null;
  excludeDomains?: string[];
  numResults?: number;
  maxResults?: number;
  timeoutMs?: number;
  endpoint?: string;
  fetchFn?: typeof fetch;
}

/**
 * Domain-neutral client for the `api.context.dev/v1/web/search` endpoint.
 */
export async function searchContextDev(
  apiKey: string,
  query: string,
  options: ContextDevSearchOptions = {}
): Promise<ContextDevSearchResponse> {
  const numResults = options.numResults ?? options.maxResults ?? 10;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const endpoint = options.endpoint ?? "https://api.context.dev/v1/web/search";
  const fetchFn = options.fetchFn ?? fetch;

  const payload: Record<string, unknown> = {
    query,
    numResults,
  };
  if (options.includeDomains && options.includeDomains.length > 0) {
    payload.includeDomains = options.includeDomains;
  }
  if (options.excludeDomains && options.excludeDomains.length > 0) {
    payload.excludeDomains = options.excludeDomains;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ContextDevApiError(
        res.status,
        `context.dev search failed (${res.status}): ${text.slice(0, 300)}`
      );
    }

    return (await res.json()) as ContextDevSearchResponse;
  } finally {
    clearTimeout(timer);
  }
}
