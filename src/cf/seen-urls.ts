import type { D1LikeDatabase } from "./types.js";

const D1_URL_HASH_CHUNK = 90;

function normalizeVersionTag(versionTag: string | null | undefined): string | null {
  if (versionTag == null || versionTag === "") {
    return null;
  }
  return versionTag;
}

/**
 * Computes a 64-character lowercase SHA-256 hex digest for a canonical URL using Web Crypto.
 */
export async function hashUrl(canonicalUrl: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalUrl));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function filterSeenUrlHashes(
  d1: D1LikeDatabase,
  sourceSlug: string,
  urlHashes: string[]
): Promise<Set<string>> {
  const uniqueHashes = Array.from(new Set(urlHashes));
  const seen = new Set<string>();
  if (uniqueHashes.length === 0) return seen;

  for (let i = 0; i < uniqueHashes.length; i += D1_URL_HASH_CHUNK) {
    const chunk = uniqueHashes.slice(i, i + D1_URL_HASH_CHUNK);
    const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");
    const { results } = await d1
      .prepare(
        `SELECT url_hash FROM source_url_seen WHERE source_slug = ?1 AND url_hash IN (${placeholders})`
      )
      .bind(sourceSlug, ...chunk)
      .all<{ url_hash: string }>();
    for (const row of results ?? []) {
      if (row.url_hash) seen.add(row.url_hash);
    }
  }

  return seen;
}

export async function markUrlsSeenBatch(
  d1: D1LikeDatabase,
  sourceSlug: string,
  urlHashes: string[]
): Promise<void> {
  const uniqueHashes = Array.from(new Set(urlHashes));
  if (uniqueHashes.length === 0) return;

  const nowIso = new Date().toISOString();
  const stmts = uniqueHashes.map((urlHash) =>
    d1
      .prepare(
        "INSERT OR IGNORE INTO source_url_seen (source_slug, url_hash, first_seen_at) VALUES (?1, ?2, ?3)"
      )
      .bind(sourceSlug, urlHash, nowIso)
  );

  if (typeof d1.batch === "function") {
    for (let i = 0; i < stmts.length; i += D1_URL_HASH_CHUNK) {
      await d1.batch(stmts.slice(i, i + D1_URL_HASH_CHUNK));
    }
  } else {
    for (const stmt of stmts) {
      await stmt.run();
    }
  }
}

export async function isUrlSeen(
  d1: D1LikeDatabase,
  sourceSlug: string,
  urlHash: string
): Promise<boolean> {
  const row = await d1
    .prepare("SELECT 1 AS ok FROM source_url_seen WHERE source_slug = ?1 AND url_hash = ?2 LIMIT 1")
    .bind(sourceSlug, urlHash)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

export async function markUrlSeen(
  d1: D1LikeDatabase,
  sourceSlug: string,
  urlHash: string
): Promise<void> {
  await d1
    .prepare(
      "INSERT OR IGNORE INTO source_url_seen (source_slug, url_hash, first_seen_at) VALUES (?1, ?2, ?3)"
    )
    .bind(sourceSlug, urlHash, new Date().toISOString())
    .run();
}

export async function pruneOldSeenUrls(
  d1: D1LikeDatabase,
  days = 90,
  options: { useLastSeenAt?: boolean } = {}
): Promise<void> {
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error("pruneOldSeenUrls requires a positive finite days value");
  }
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const sql = options.useLastSeenAt
    ? `DELETE FROM source_url_seen
       WHERE (last_seen_at IS NOT NULL AND last_seen_at < ?1)
          OR (last_seen_at IS NULL AND first_seen_at < ?1)`
    : "DELETE FROM source_url_seen WHERE first_seen_at < ?1";
  await d1.prepare(sql).bind(cutoffIso).run();
}

interface SeenUrlRow {
  url_hash: string;
  version_tag: string | null;
  last_seen_at: string | null;
  first_seen_at: string | null;
}

interface SeenUrlRecord {
  versionTag: string | null;
  lastSeenAt: string | null;
  firstSeenAt: string | null;
}

/**
 * Filters a batch of URL items, returning only items that are unseen, have a
 * modified `versionTag`, or exceed `recheckAfterMs` since last seen.
 */
export async function filterUnseenOrChangedUrls<
  T extends { urlHash: string; versionTag?: string | null },
>(
  d1: D1LikeDatabase,
  sourceSlug: string,
  items: T[],
  options?: { recheckAfterMs?: number; nowMs?: number }
): Promise<T[]> {
  if (items.length === 0) return [];

  const uniqueHashes = Array.from(new Set(items.map((item) => item.urlHash)));
  const seen = new Map<string, SeenUrlRecord>();

  for (let i = 0; i < uniqueHashes.length; i += D1_URL_HASH_CHUNK) {
    const chunk = uniqueHashes.slice(i, i + D1_URL_HASH_CHUNK);
    const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");
    const { results } = await d1
      .prepare(
        `SELECT url_hash, version_tag, last_seen_at, first_seen_at
         FROM source_url_seen
         WHERE source_slug = ?1 AND url_hash IN (${placeholders})`
      )
      .bind(sourceSlug, ...chunk)
      .all<SeenUrlRow>();
    for (const row of results ?? []) {
      if (row.url_hash) {
        seen.set(row.url_hash, {
          versionTag: normalizeVersionTag(row.version_tag),
          lastSeenAt: row.last_seen_at ?? null,
          firstSeenAt: row.first_seen_at ?? null,
        });
      }
    }
  }

  const recheckAfterMs =
    options?.recheckAfterMs != null && Number.isFinite(options.recheckAfterMs)
      ? options.recheckAfterMs
      : null;
  const nowMs = options?.nowMs ?? Date.now();
  const emittedIndex = new Map<string, number>();
  const due: T[] = [];

  for (const item of items) {
    const incomingTag = normalizeVersionTag(item.versionTag);
    const existingIdx = emittedIndex.get(item.urlHash);
    if (existingIdx !== undefined) {
      const prev = due[existingIdx];
      if (prev && incomingTag !== null) {
        const record = seen.get(item.urlHash);
        if (!record || incomingTag !== record.versionTag) {
          due[existingIdx] = item;
        }
      }
      continue;
    }
    const record = seen.get(item.urlHash);
    if (!record) {
      emittedIndex.set(item.urlHash, due.length);
      due.push(item);
      continue;
    }
    const existingTag = record.versionTag;
    if (incomingTag !== null && incomingTag !== existingTag) {
      emittedIndex.set(item.urlHash, due.length);
      due.push(item);
      continue;
    }
    if (recheckAfterMs !== null) {
      const referenceIso = record.lastSeenAt ?? record.firstSeenAt;
      const lastSeenMs = referenceIso ? Date.parse(referenceIso) : Number.NaN;
      if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs >= recheckAfterMs) {
        emittedIndex.set(item.urlHash, due.length);
        due.push(item);
      }
    }
  }

  return due;
}

/**
 * Upserts seen URLs with optional `versionTag` and updates `last_seen_at`
 * (requires `version_tag` and `last_seen_at` columns from `CRAWL_OPS_SCHEMA_SQL`).
 */
export async function upsertSeenUrlsBatch(
  d1: D1LikeDatabase,
  sourceSlug: string,
  items: Array<{ urlHash: string; versionTag?: string | null }>
): Promise<void> {
  if (items.length === 0) return;

  const deduped = new Map<string, string | null>();
  for (const item of items) {
    const incomingTag = normalizeVersionTag(item.versionTag);
    if (!deduped.has(item.urlHash)) {
      deduped.set(item.urlHash, incomingTag);
    } else if (incomingTag !== null) {
      deduped.set(item.urlHash, incomingTag);
    }
  }

  const nowIso = new Date().toISOString();
  const stmts = Array.from(deduped.entries()).map(([urlHash, versionTag]) =>
    d1
      .prepare(
        `INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at, version_tag, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?3)
         ON CONFLICT(source_slug, url_hash) DO UPDATE SET
           version_tag = COALESCE(excluded.version_tag, source_url_seen.version_tag),
           last_seen_at = excluded.last_seen_at`
      )
      .bind(sourceSlug, urlHash, nowIso, versionTag)
  );

  if (typeof d1.batch === "function") {
    for (let i = 0; i < stmts.length; i += D1_URL_HASH_CHUNK) {
      await d1.batch(stmts.slice(i, i + D1_URL_HASH_CHUNK));
    }
  } else {
    for (const stmt of stmts) {
      await stmt.run();
    }
  }
}
