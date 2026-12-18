import type { Fetcher } from "../fetch/fetcher.js";
import {
  type DiscoveredFeed,
  discoverFeedsFromHtml,
  isFullContentFeed,
  parseFeed,
} from "../parse/feed-parser.js";
import type { FeedProbeResult } from "./types.js";

export const COMMON_FEED_PATHS = [
  "/feed",
  "/feed/",
  "/rss",
  "/rss.xml",
  "/atom.xml",
  "/index.xml",
  "/feed.xml",
  "/feeds/posts/default",
] as const;

export interface ProbeFeedsParams {
  finalUrl: string;
  homepageHtml?: string;
  seedFeedUrls?: string[];
  discoveredFeeds?: DiscoveredFeed[];
  commonPaths?: readonly string[];
  maxCandidates?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetcher: Fetcher;
}

/**
 * Discovers and validates an RSS, Atom, or JSON Feed by checking seeded URLs,
 * HTML `<link rel="alternate">` tags, and common feed paths in order.
 */
export async function probeFeeds(params: ProbeFeedsParams): Promise<FeedProbeResult> {
  const candidates: string[] = [];
  const pushCandidate = (url: string | null | undefined) => {
    if (!url) return;
    if (!candidates.includes(url)) {
      candidates.push(url);
    }
  };

  for (const seedUrl of params.seedFeedUrls ?? []) {
    pushCandidate(seedUrl);
  }

  let discovered: DiscoveredFeed[] = params.discoveredFeeds ?? [];
  if (!params.discoveredFeeds && params.homepageHtml) {
    try {
      discovered = discoverFeedsFromHtml(params.homepageHtml, params.finalUrl);
    } catch {
      discovered = [];
    }
  }
  for (const feed of discovered) {
    pushCandidate(feed.url);
  }

  for (const path of params.commonPaths ?? COMMON_FEED_PATHS) {
    try {
      pushCandidate(new URL(path, params.finalUrl).toString());
    } catch {
      // ignore invalid path/base URL
    }
  }

  const limit = params.maxCandidates ?? candidates.length;
  const testedUrls: string[] = [];

  for (const candidateUrl of candidates.slice(0, limit)) {
    testedUrls.push(candidateUrl);
    try {
      const res = await params.fetcher.fetch({
        url: candidateUrl,
        timeoutMs: params.timeoutMs ?? 10_000,
        maxBytes: params.maxBytes,
      });
      if (res.status >= 400 || !res.body) continue;
      const parsed = parseFeed(res.body, res.finalUrl);
      if (parsed.items.length > 0) {
        return {
          feedUrl: res.finalUrl,
          feedType: parsed.format,
          feedTitle: parsed.title,
          isFullContent: isFullContentFeed(parsed.items),
          itemCount: parsed.items.length,
          testedUrls,
        };
      }
    } catch {
      // try next candidate
    }
  }

  return {
    feedUrl: null,
    feedType: null,
    feedTitle: null,
    isFullContent: false,
    itemCount: 0,
    testedUrls,
  };
}
