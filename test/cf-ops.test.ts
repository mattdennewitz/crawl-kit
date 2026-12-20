import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  CRAWL_OPS_SCHEMA_SQL,
  type D1LikeDatabase,
  type D1LikePreparedStatement,
  type QueueLike,
  type R2LikeBucket,
  consumeDailyBudget,
  consumeDailyBudgetBatch,
  createCfBrowserFetcher,
  createD1DailyBudgetStore,
  filterSeenUrlHashes,
  filterUnseenOrChangedUrls,
  getDailyBudgetUsage,
  getGzippedText,
  gunzipToString,
  gzipString,
  hashUrl,
  markUrlsSeenBatch,
  pruneOldSeenUrls,
  putGzippedText,
  recordDomainBackoff,
  refundDailyBudget,
  refundDailyBudgetBatch,
  sendQueueBatch,
  upsertSeenUrlsBatch,
  waitForDomainPoliteness,
} from "../src/cf/index.js";
import { DailyBudgetExhaustedError, wrapWithDailyBudget } from "../src/core/fetch/index.js";

function wrapSqliteAsD1(db: DatabaseSync): D1LikeDatabase {
  const createStmt = (sql: string, boundArgs: unknown[] = []): D1LikePreparedStatement => {
    // node:sqlite uses ?NNN or ? placeholders; our SQL uses ?1, ?2, etc. which SQLite supports natively
    const stmt: D1LikePreparedStatement = {
      bind(...values: unknown[]) {
        return createStmt(sql, values);
      },
      async first<T>() {
        const prepared = db.prepare(sql);
        const row = prepared.get(...(boundArgs as Array<string | number | null>));
        return (row ?? null) as T | null;
      },
      async all<T>() {
        const prepared = db.prepare(sql);
        const rows = prepared.all(...(boundArgs as Array<string | number | null>));
        return { results: rows as T[] };
      },
      async run() {
        const prepared = db.prepare(sql);
        const info = prepared.run(...(boundArgs as Array<string | number | null>));
        return { meta: { changes: Number(info.changes) } };
      },
    };
    return stmt;
  };

  return {
    prepare(query: string) {
      return createStmt(query);
    },
    async batch<T>(statements: D1LikePreparedStatement[]) {
      const results: Array<{ results?: T[] }> = [];
      db.exec("BEGIN");
      try {
        for (const s of statements) {
          await s.run();
          results.push({ results: [] });
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };
}

describe("Cloudflare crawl-kit ops helpers", () => {
  it("executes CRAWL_OPS_SCHEMA_SQL and supports immutable + versioned URL deduplication", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      await markUrlsSeenBatch(d1, "shop-a", ["h1", "h2"]);
      const seen = await filterSeenUrlHashes(d1, "shop-a", ["h1", "h2", "h3"]);
      expect(Array.from(seen).sort()).toEqual(["h1", "h2"]);

      // Version-aware catalog recrawl checks
      await upsertSeenUrlsBatch(d1, "shop-b", [
        { urlHash: "p1", versionTag: "2026-12-01" },
        { urlHash: "p2", versionTag: "2026-12-01" },
      ]);

      const due = await filterUnseenOrChangedUrls(d1, "shop-b", [
        { urlHash: "p1", versionTag: "2026-12-01", url: "/p1" }, // unchanged -> skip
        { urlHash: "p2", versionTag: "2026-12-10", url: "/p2" }, // changed -> recrawl
        { urlHash: "p3", versionTag: "2026-12-10", url: "/p3" }, // new -> crawl
      ]);
      expect(due.map((d) => d.url)).toEqual(["/p2", "/p3"]);
    } finally {
      rawDb.close();
    }
  });

  it("enforces daily_budgets atomically for single and batch grants + refunds", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      expect(await consumeDailyBudget(d1, "zyte", 2, "2026-12-17")).toBe(true);
      expect(await consumeDailyBudget(d1, "zyte", 2, "2026-12-17")).toBe(true);
      expect(await consumeDailyBudget(d1, "zyte", 2, "2026-12-17")).toBe(false);

      await refundDailyBudget(d1, "zyte", "2026-12-17");
      expect(await consumeDailyBudget(d1, "zyte", 2, "2026-12-17")).toBe(true);

      const granted = await consumeDailyBudgetBatch(d1, "browser_run", 5, 3, "2026-12-17");
      expect(granted).toBe(3);
      await refundDailyBudgetBatch(d1, "browser_run", 2, "2026-12-17");
      expect(await consumeDailyBudgetBatch(d1, "browser_run", 5, 3, "2026-12-17")).toBe(2);
    } finally {
      rawDb.close();
    }
  });

  it("records domain politeness timestamps and sends chunked queue batches", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      await waitForDomainPoliteness(d1, "https://boomkat.com/products/1", {
        defaultMinDelayMs: 5,
        maxWaitMs: 10,
      });
      const row = rawDb
        .prepare("SELECT hostname, min_delay_ms FROM domain_crawl_state WHERE hostname = ?")
        .get("boomkat.com") as { hostname: string; min_delay_ms: number } | undefined;
      expect(row).toEqual({ hostname: "boomkat.com", min_delay_ms: 5 });
    } finally {
      rawDb.close();
    }

    const batches: number[] = [];
    const queue: QueueLike<number> = {
      async send() {},
      async sendBatch(msgs) {
        batches.push(msgs.length);
      },
    };
    await sendQueueBatch(
      queue,
      Array.from({ length: 125 }, (_, i) => i),
      50
    );
    expect(batches).toEqual([50, 50, 25]);
  });

  it("round-trips gzipped R2 payloads and calls Cloudflare Browser Rendering", async () => {
    const store = new Map<string, Uint8Array>();
    const bucket: R2LikeBucket = {
      async put(key, value) {
        store.set(key, value);
      },
      async get(key) {
        const bytes = store.get(key);
        if (!bytes) return null;
        return {
          async arrayBuffer() {
            return new Uint8Array(bytes).buffer;
          },
        };
      },
    };

    await putGzippedText(bucket, "test/doc.md.gz", "Hello **Vinyl**!", "text/markdown");
    const restored = await getGzippedText(bucket, "test/doc.md.gz");
    expect(restored).toBe("Hello **Vinyl**!");
    expect(await getGzippedText(bucket, "missing")).toBeNull();

    const fetchFn = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ success: true, result: "<html><body>Rendered</body></html>" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );
    const cfBrowser = createCfBrowserFetcher({
      accountId: "acc-123",
      apiToken: "tok-abc",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const res = await cfBrowser.fetch({ url: "https://store.example.org/p/1" });
    expect(res.tierUsed).toBe("cf_browser");
    expect(res.body).toBe("<html><body>Rendered</body></html>");
  });

  it("hashes URLs deterministically and handles seen-url pruning, recheck, empty tags, and >90 chunking", async () => {
    const h1 = await hashUrl("https://example.com/release/1");
    const h1Repeat = await hashUrl("https://example.com/release/1");
    const h2 = await hashUrl("https://example.com/release/2");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h1Repeat);
    expect(h1).not.toBe(h2);

    // Legacy table without last_seen_at column: default pruneOldSeenUrls remains compatible
    const legacyDb = new DatabaseSync(":memory:");
    legacyDb.exec(`
      CREATE TABLE source_url_seen (
        source_slug TEXT NOT NULL,
        url_hash TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY (source_slug, url_hash)
      );
    `);
    const legacyD1 = wrapSqliteAsD1(legacyDb);
    try {
      const oldIso = new Date(Date.now() - 120 * 86_400_000).toISOString();
      const recentIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
      legacyDb
        .prepare(
          "INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at) VALUES (?, ?, ?)"
        )
        .run("legacy", "old-item", oldIso);
      legacyDb
        .prepare(
          "INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at) VALUES (?, ?, ?)"
        )
        .run("legacy", "recent-item", recentIso);

      await expect(pruneOldSeenUrls(legacyD1, 0)).rejects.toThrow(
        "pruneOldSeenUrls requires a positive finite days value"
      );
      await expect(pruneOldSeenUrls(legacyD1, -3)).rejects.toThrow(
        "pruneOldSeenUrls requires a positive finite days value"
      );
      await expect(pruneOldSeenUrls(legacyD1, Number.NaN)).rejects.toThrow(
        "pruneOldSeenUrls requires a positive finite days value"
      );
      await expect(pruneOldSeenUrls(legacyD1, Number.POSITIVE_INFINITY)).rejects.toThrow(
        "pruneOldSeenUrls requires a positive finite days value"
      );

      await pruneOldSeenUrls(legacyD1, 90);
      const remainingLegacy = legacyDb
        .prepare("SELECT url_hash FROM source_url_seen ORDER BY url_hash")
        .all() as Array<{ url_hash: string }>;
      expect(remainingLegacy).toEqual([{ url_hash: "recent-item" }]);
    } finally {
      legacyDb.close();
    }

    // Full schema: useLastSeenAt preserves active catalog items, recheckAfterMs, empty tags, >90 chunking
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      const oldIso = new Date(Date.now() - 120 * 86_400_000).toISOString();
      const activeLastSeenIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
      rawDb
        .prepare(
          `INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at, version_tag, last_seen_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run("shop", "active-old", oldIso, "v1", activeLastSeenIso);
      rawDb
        .prepare(
          `INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at, version_tag, last_seen_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run("shop", "stale-old", oldIso, "v1", oldIso);
      rawDb
        .prepare(
          `INSERT INTO source_url_seen (source_slug, url_hash, first_seen_at, version_tag, last_seen_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run("shop", "null-last-old", oldIso, "v1", null);

      await pruneOldSeenUrls(d1, 90, { useLastSeenAt: true });
      const afterPrune = rawDb
        .prepare("SELECT url_hash FROM source_url_seen ORDER BY url_hash")
        .all() as Array<{ url_hash: string }>;
      expect(afterPrune).toEqual([{ url_hash: "active-old" }]);

      // Duplicate mixed-tag items + empty string normalization in upsertSeenUrlsBatch
      await upsertSeenUrlsBatch(d1, "shop", [
        { urlHash: "dup-keep", versionTag: "v1" },
        { urlHash: "dup-keep", versionTag: null },
        { urlHash: "dup-keep", versionTag: "" },
        { urlHash: "dup-promote", versionTag: "" },
        { urlHash: "dup-promote", versionTag: "v2" },
        { urlHash: "empty-tag", versionTag: "" },
      ]);

      const tagRows = rawDb
        .prepare(
          "SELECT url_hash, version_tag FROM source_url_seen WHERE source_slug = ? ORDER BY url_hash"
        )
        .all("shop") as Array<{ url_hash: string; version_tag: string | null }>;
      expect(tagRows).toEqual([
        { url_hash: "active-old", version_tag: "v1" },
        { url_hash: "dup-keep", version_tag: "v1" },
        { url_hash: "dup-promote", version_tag: "v2" },
        { url_hash: "empty-tag", version_tag: null },
      ]);

      // Empty incoming tag is treated as null and never triggers false change
      const emptyCheck = await filterUnseenOrChangedUrls(d1, "shop", [
        { urlHash: "dup-keep", versionTag: "" },
        { urlHash: "empty-tag", versionTag: "" },
        { urlHash: "empty-tag", versionTag: null },
      ]);
      expect(emptyCheck).toEqual([]);

      // recheckAfterMs re-emits stale items even when versionTag is unchanged
      const nowMs = Date.now();
      const recheckDue = await filterUnseenOrChangedUrls(
        d1,
        "shop",
        [
          { urlHash: "active-old", versionTag: "v1" }, // 2 days old >= 1 day -> due
          { urlHash: "dup-keep", versionTag: "v1" }, // just upserted < 1 day -> skip
        ],
        { recheckAfterMs: 86_400_000, nowMs }
      );
      expect(recheckDue.map((x) => x.urlHash)).toEqual(["active-old"]);

      // > 90 hash chunking across upsert, filterSeenUrlHashes, and filterUnseenOrChangedUrls
      const bulkItems = Array.from({ length: 195 }, (_, idx) => ({
        urlHash: `bulk-${idx}`,
        versionTag: idx % 2 === 0 ? "v1" : null,
      }));
      await upsertSeenUrlsBatch(d1, "bulk-src", bulkItems);

      const queryHashes = [...bulkItems.map((b) => b.urlHash), "bulk-missing-1", "bulk-missing-2"];
      const seenSet = await filterSeenUrlHashes(d1, "bulk-src", queryHashes);
      expect(seenSet.size).toBe(195);
      expect(seenSet.has("bulk-0")).toBe(true);
      expect(seenSet.has("bulk-194")).toBe(true);
      expect(seenSet.has("bulk-missing-1")).toBe(false);

      const bulkDue = await filterUnseenOrChangedUrls(d1, "bulk-src", [
        ...bulkItems,
        { urlHash: "bulk-0", versionTag: "v2" },
        { urlHash: "bulk-195", versionTag: "v1" },
      ]);
      expect(bulkDue).toEqual([
        { urlHash: "bulk-0", versionTag: "v2" },
        { urlHash: "bulk-195", versionTag: "v1" },
      ]);
    } finally {
      rawDb.close();
    }
  });

  it("guards NaN/Infinity/fractional budget inputs and reports getDailyBudgetUsage", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      expect(await getDailyBudgetUsage(d1, "zyte", "2026-12-17")).toBeNull();

      expect(await consumeDailyBudget(d1, "zyte", Number.NaN, "2026-12-17")).toBe(false);
      expect(await consumeDailyBudget(d1, "zyte", Number.POSITIVE_INFINITY, "2026-12-17")).toBe(
        false
      );
      expect(await consumeDailyBudget(d1, "zyte", 0, "2026-12-17")).toBe(false);
      expect(await consumeDailyBudget(d1, "zyte", -2, "2026-12-17")).toBe(false);
      expect(await consumeDailyBudget(d1, "zyte", 0.9, "2026-12-17")).toBe(false);

      // Fractional limit floors to 2
      expect(await consumeDailyBudget(d1, "zyte", 2.9, "2026-12-17")).toBe(true);
      expect(await consumeDailyBudget(d1, "zyte", 2.9, "2026-12-17")).toBe(true);
      expect(await consumeDailyBudget(d1, "zyte", 2.9, "2026-12-17")).toBe(false);
      expect(await getDailyBudgetUsage(d1, "zyte", "2026-12-17")).toEqual({
        usedCount: 2,
        limitCount: 2,
      });

      // Batch guards
      expect(await consumeDailyBudgetBatch(d1, "browser", Number.NaN, 5, "2026-12-17")).toBe(0);
      expect(
        await consumeDailyBudgetBatch(d1, "browser", Number.POSITIVE_INFINITY, 5, "2026-12-17")
      ).toBe(0);
      expect(await consumeDailyBudgetBatch(d1, "browser", 5, Number.NaN, "2026-12-17")).toBe(0);
      expect(
        await consumeDailyBudgetBatch(d1, "browser", 5, Number.POSITIVE_INFINITY, "2026-12-17")
      ).toBe(0);
      expect(await consumeDailyBudgetBatch(d1, "browser", 2.8, 3.9, "2026-12-17")).toBe(2);
      expect(await getDailyBudgetUsage(d1, "browser", "2026-12-17")).toEqual({
        usedCount: 2,
        limitCount: 3,
      });

      await refundDailyBudgetBatch(d1, "browser", Number.NaN, "2026-12-17");
      await refundDailyBudgetBatch(d1, "browser", Number.POSITIVE_INFINITY, "2026-12-17");
      await refundDailyBudgetBatch(d1, "browser", 0.5, "2026-12-17");
      expect(await getDailyBudgetUsage(d1, "browser", "2026-12-17")).toEqual({
        usedCount: 2,
        limitCount: 3,
      });

      await refundDailyBudgetBatch(d1, "browser", 1, "2026-12-17");
      expect(await getDailyBudgetUsage(d1, "browser", "2026-12-17")).toEqual({
        usedCount: 1,
        limitCount: 3,
      });
    } finally {
      rawDb.close();
    }
  });

  it("updates minDelayMs, reserves slots before waiting, and enforces domain delay", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      await waitForDomainPoliteness(d1, "https://label.example.org/1", {
        defaultMinDelayMs: 15,
        maxWaitMs: 200,
      });
      // Preserves existing min_delay_ms when minDelayMs is omitted
      await waitForDomainPoliteness(d1, "https://label.example.org/2", {
        defaultMinDelayMs: 999,
        maxWaitMs: 200,
      });
      const beforeUpdate = rawDb
        .prepare("SELECT min_delay_ms FROM domain_crawl_state WHERE hostname = ?")
        .get("label.example.org") as { min_delay_ms: number };
      expect(beforeUpdate.min_delay_ms).toBe(15);

      // Updates min_delay_ms when explicit minDelayMs is provided, reserves slot before waiting, and enforces wait
      const originalSetTimeout = globalThis.setTimeout;
      let reservedDuringWait: { last_fetched_at: string; min_delay_ms: number } | undefined;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number) => {
        reservedDuringWait = rawDb
          .prepare(
            "SELECT last_fetched_at, min_delay_ms FROM domain_crawl_state WHERE hostname = ?"
          )
          .get("label.example.org") as
          | { last_fetched_at: string; min_delay_ms: number }
          | undefined;
        return originalSetTimeout(fn, delay);
      }) as typeof setTimeout);

      const start = Date.now();
      await waitForDomainPoliteness(d1, "https://label.example.org/3", {
        minDelayMs: 45,
        maxWaitMs: 200,
      });
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(25);
      expect(reservedDuringWait?.min_delay_ms).toBe(45);
      expect(Date.parse(reservedDuringWait?.last_fetched_at ?? "")).toBeGreaterThan(start);

      const afterUpdate = rawDb
        .prepare("SELECT min_delay_ms FROM domain_crawl_state WHERE hostname = ?")
        .get("label.example.org") as { min_delay_ms: number };
      expect(afterUpdate.min_delay_ms).toBe(45);
    } finally {
      vi.restoreAllMocks();
      rawDb.close();
    }
  });

  it("clamps sendQueueBatch chunkSize and falls back to queue.send", async () => {
    const zeroBatches: number[] = [];
    const batchQueue: QueueLike<number> = {
      async send() {},
      async sendBatch(msgs) {
        zeroBatches.push(msgs.length);
      },
    };
    await sendQueueBatch(batchQueue, [1, 2, 3], 0);
    expect(zeroBatches).toEqual([1, 1, 1]);

    const negativeBatches: number[] = [];
    await sendQueueBatch(
      {
        async send() {},
        async sendBatch(msgs) {
          negativeBatches.push(msgs.length);
        },
      },
      [1, 2],
      -10
    );
    expect(negativeBatches).toEqual([1, 1]);

    const largeBatches: number[] = [];
    await sendQueueBatch(
      {
        async send() {},
        async sendBatch(msgs) {
          largeBatches.push(msgs.length);
        },
      },
      Array.from({ length: 105 }, (_, i) => i),
      250
    );
    expect(largeBatches).toEqual([100, 5]);

    const nanBatches: number[] = [];
    await sendQueueBatch(
      {
        async send() {},
        async sendBatch(msgs) {
          nanBatches.push(msgs.length);
        },
      },
      Array.from({ length: 102 }, (_, i) => i),
      Number.NaN
    );
    expect(nanBatches).toEqual([100, 2]);

    const sentIndividually: string[] = [];
    const sendOnlyQueue: QueueLike<string> = {
      async send(msg) {
        sentIndividually.push(msg);
      },
    };
    await sendQueueBatch(sendOnlyQueue, ["a", "b", "c"], 10);
    expect(sentIndividually).toEqual(["a", "b", "c"]);
  });

  it("enforces maxDecompressedBytes on gzip and supports non-gzip R2 fallback", async () => {
    const store = new Map<string, Uint8Array>();
    const bucket: R2LikeBucket = {
      async put(key, value) {
        store.set(key, value);
      },
      async get(key) {
        const bytes = store.get(key);
        if (!bytes) return null;
        return {
          async arrayBuffer() {
            return new Uint8Array(bytes).buffer;
          },
        };
      },
    };

    const bigText = "A".repeat(1024);
    const compressed = await gzipString(bigText);
    const gzBuffer = new Uint8Array(compressed).buffer;
    expect(await gunzipToString(gzBuffer, 1024)).toBe(bigText);
    await expect(gunzipToString(gzBuffer, 100)).rejects.toThrow("exceeds limit of 100 bytes");

    await putGzippedText(bucket, "big.txt.gz", bigText);
    await expect(getGzippedText(bucket, "big.txt.gz", 100)).rejects.toThrow(
      "exceeds limit of 100 bytes"
    );

    // Non-gzip fallback (e.g. R2/Miniflare transparent decompression)
    const plainBytes = new TextEncoder().encode("Plain UTF-8 payload");
    await bucket.put("plain.txt", plainBytes);
    expect(await getGzippedText(bucket, "plain.txt")).toBe("Plain UTF-8 payload");
    await expect(getGzippedText(bucket, "plain.txt", 5)).rejects.toThrow(
      "exceeds limit of 5 bytes"
    );

    // gunzipToString accepts Uint8Array directly
    expect(await gunzipToString(compressed, 1024)).toBe(bigText);
  });

  it("uses indexed query plan for pruneOldSeenUrls(useLastSeenAt), upgrades duplicate unseen versionTag, and enforces monotonic/trailing-dot politeness", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      // 1. Verify sargable index plan (no full-table SCAN) for useLastSeenAt prune query
      const plan = rawDb
        .prepare(
          `EXPLAIN QUERY PLAN
           DELETE FROM source_url_seen
           WHERE (last_seen_at IS NOT NULL AND last_seen_at < ?1)
              OR (last_seen_at IS NULL AND first_seen_at < ?1)`
        )
        .all("2026-01-01T00:00:00.000Z") as Array<{ detail: string }>;
      expect(plan.some((p) => p.detail.includes("SCAN source_url_seen"))).toBe(false);
      expect(plan.some((p) => p.detail.includes("idx_url_seen_last_seen"))).toBe(true);

      // 2. Duplicate unseen URL with null tag followed by non-null tag keeps the non-null tag
      const due = await filterUnseenOrChangedUrls(d1, "shop-dup", [
        { urlHash: "u1", versionTag: null, label: "first-null" },
        { urlHash: "u1", versionTag: "2026-12-17", label: "second-tagged" },
        { urlHash: "u2", versionTag: "v1", label: "first-tagged" },
        { urlHash: "u2", versionTag: null, label: "second-null" },
      ]);
      expect(due).toEqual([
        { urlHash: "u1", versionTag: "2026-12-17", label: "second-tagged" },
        { urlHash: "u2", versionTag: "v1", label: "first-tagged" },
      ]);

      // 3. Politeness trailing-dot normalization + non-rewinding last_fetched_at under maxWaitMs clamp
      const farFutureIso = new Date(Date.now() + 60_000).toISOString();
      rawDb
        .prepare(
          "INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms) VALUES (?, ?, ?)"
        )
        .run("hardwax.com", farFutureIso, 1500);

      await waitForDomainPoliteness(d1, "https://hardwax.com./records/1", {
        maxWaitMs: 5,
      });

      const rows = rawDb
        .prepare(
          "SELECT hostname, last_fetched_at FROM domain_crawl_state WHERE hostname LIKE 'hardwax%'"
        )
        .all() as Array<{ hostname: string; last_fetched_at: string }>;
      expect(rows).toEqual([{ hostname: "hardwax.com", last_fetched_at: farFutureIso }]);

      // 4. Concurrent CAS contention serializes two parallel callers into staggered slots
      const seedIso = new Date().toISOString();
      rawDb
        .prepare(
          "INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms) VALUES (?, ?, ?)"
        )
        .run("race.example.org", seedIso, 25);

      const t0 = Date.now();
      await Promise.all([
        waitForDomainPoliteness(d1, "https://race.example.org/1", { maxWaitMs: 500 }),
        waitForDomainPoliteness(d1, "https://race.example.org/2", { maxWaitMs: 500 }),
      ]);
      const raceRow = rawDb
        .prepare("SELECT last_fetched_at FROM domain_crawl_state WHERE hostname = ?")
        .get("race.example.org") as { last_fetched_at: string };
      // Two serialized +25ms reservations advance last_fetched_at by at least ~40ms from seed
      expect(Date.parse(raceRow.last_fetched_at) - Date.parse(seedIso)).toBeGreaterThanOrEqual(45);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(40);

      // 5. Non-.000Z ISO timestamps (e.g. without fractional seconds) advance cleanly within same second
      const sameSecNoMs = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      rawDb
        .prepare(
          "INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms) VALUES (?, ?, ?)"
        )
        .run("noms.example.org", sameSecNoMs, 15);
      await waitForDomainPoliteness(d1, "https://noms.example.org/page", { maxWaitMs: 50 });
      const noMsRow = rawDb
        .prepare("SELECT last_fetched_at FROM domain_crawl_state WHERE hostname = ?")
        .get("noms.example.org") as { last_fetched_at: string };
      expect(noMsRow.last_fetched_at).not.toBe(sameSecNoMs);
      expect(Date.parse(noMsRow.last_fetched_at)).toBeGreaterThan(Date.parse(sameSecNoMs));

      // 6. Corrupt min_delay_ms in DB does not poison timestamp math with NaN
      const staleIso = new Date(Date.now() - 10_000).toISOString();
      rawDb
        .prepare(
          "INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms) VALUES (?, ?, ?)"
        )
        .run("corrupt.example.org", staleIso, "not-a-number");
      await waitForDomainPoliteness(d1, "https://corrupt.example.org/p", {
        defaultMinDelayMs: 25,
        maxWaitMs: 50,
      });
      const healedRow = rawDb
        .prepare("SELECT last_fetched_at FROM domain_crawl_state WHERE hostname = ?")
        .get("corrupt.example.org") as { last_fetched_at: string };
      expect(Number.isFinite(Date.parse(healedRow.last_fetched_at))).toBe(true);
      expect(Date.parse(healedRow.last_fetched_at)).toBeGreaterThan(Date.parse(staleIso));

      // 7. Duplicate urlHash with different non-null versionTags aligns with upsertSeenUrlsBatch (latest wins)
      const unseenDup = await filterUnseenOrChangedUrls(d1, "shop-dup-tags", [
        { urlHash: "u-dup", versionTag: "v1", label: "first" },
        { urlHash: "u-dup", versionTag: "v2", label: "second" },
      ]);
      expect(unseenDup).toEqual([{ urlHash: "u-dup", versionTag: "v2", label: "second" }]);

      await upsertSeenUrlsBatch(d1, "shop-dup-changed", [{ urlHash: "u-chg", versionTag: "v0" }]);
      const changedDup = await filterUnseenOrChangedUrls(d1, "shop-dup-changed", [
        { urlHash: "u-chg", versionTag: "v1", label: "first" },
        { urlHash: "u-chg", versionTag: "v2", label: "second" },
      ]);
      expect(changedDup).toEqual([{ urlHash: "u-chg", versionTag: "v2", label: "second" }]);
    } finally {
      rawDb.close();
    }
  });

  it("handles minimal D1 mocks in politeness and validates CF Browser Rendering error shapes and JSON stream caps", async () => {
    // 1. Minimal D1 mock whose run() resolves undefined
    const makeMinimalStmt = (): D1LikePreparedStatement => ({
      bind: () => makeMinimalStmt(),
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => undefined as unknown as { meta?: { changes?: number } },
    });
    const minimalD1: D1LikeDatabase = {
      prepare: () => makeMinimalStmt(),
      batch: async () => [],
    };
    await expect(
      waitForDomainPoliteness(minimalD1, "https://minimal.example.org/1")
    ).resolves.toBeUndefined();

    // 2. CF Browser errors array containing null does not throw TypeError
    const cfErrorFetcher = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      fetchFn: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, errors: [null, { message: "render timeout" }] }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          }
        )
      ) as unknown as typeof fetch,
    });
    await expect(cfErrorFetcher.fetch({ url: "https://shop.example.org/fail" })).rejects.toThrow(
      /Cloudflare Browser Rendering failed: render timeout/
    );

    // 3. CF Browser JSON response enforces maxBytes cap
    const cfLargeFetcher = createCfBrowserFetcher({
      accountId: "acc",
      apiToken: "tok",
      maxBytes: 10,
      fetchFn: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ success: true, result: "<html><body>Too long</body></html>" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          }
        )
      ) as unknown as typeof fetch,
    });
    await expect(cfLargeFetcher.fetch({ url: "https://shop.example.org/big" })).rejects.toThrow(
      /exceeded 10 bytes cap/
    );
  });

  it("createD1DailyBudgetStore integrates cleanly with wrapWithDailyBudget", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      const inner = {
        async fetch(req: { url: string }) {
          return {
            status: 200,
            finalUrl: req.url,
            etag: null,
            lastModified: null,
            contentType: "text/html",
            body: "ok",
            notModified: false,
            tierUsed: "context_dev" as const,
          };
        },
      };

      const guarded = wrapWithDailyBudget(inner, {
        service: "context_dev",
        limit: 3,
        reserveChunkSize: 2,
        store: createD1DailyBudgetStore(d1),
        now: () => Date.parse("2026-12-20T12:00:00Z"),
      });

      await guarded.fetch({ url: "https://shop.example.org/1" });
      await guarded.fetch({ url: "https://shop.example.org/2" });
      await guarded.fetch({ url: "https://shop.example.org/3" });
      await expect(guarded.fetch({ url: "https://shop.example.org/4" })).rejects.toBeInstanceOf(
        DailyBudgetExhaustedError
      );

      expect(await getDailyBudgetUsage(d1, "context_dev", "2026-12-20")).toEqual({
        usedCount: 3,
        limitCount: 3,
      });
    } finally {
      rawDb.close();
    }
  });

  it("recordDomainBackoff advances last_fetched_at monotonically, respects maxBackoffMs, and makes waitForDomainPoliteness wait", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(CRAWL_OPS_SCHEMA_SQL);
    const d1 = wrapSqliteAsD1(rawDb);

    try {
      const baseNow = Date.now();
      // Backoff clamped to maxBackoffMs (200ms)
      await recordDomainBackoff(d1, "https://throttled.example.org./api", 60_000, {
        maxBackoffMs: 200,
        nowMs: baseNow,
      });
      const firstRow = rawDb
        .prepare("SELECT hostname, last_fetched_at FROM domain_crawl_state WHERE hostname = ?")
        .get("throttled.example.org") as { hostname: string; last_fetched_at: string };
      expect(Date.parse(firstRow.last_fetched_at)).toBe(baseNow + 200);

      // Shorter backoff must NOT rewind last_fetched_at
      await recordDomainBackoff(d1, "https://throttled.example.org/api", 50, {
        nowMs: baseNow,
      });
      const secondRow = rawDb
        .prepare("SELECT last_fetched_at FROM domain_crawl_state WHERE hostname = ?")
        .get("throttled.example.org") as { last_fetched_at: string };
      expect(secondRow.last_fetched_at).toBe(firstRow.last_fetched_at);

      // waitForDomainPoliteness respects the recorded backoff window
      const start = Date.now();
      await waitForDomainPoliteness(d1, "https://throttled.example.org/next", {
        maxWaitMs: 300,
        minDelayMs: 0,
      });
      expect(Date.now() - start).toBeGreaterThanOrEqual(80);

      // Out-of-range Date value is safely ignored without throwing
      await expect(
        recordDomainBackoff(d1, "https://invalid-date.example.org/api", 1000, {
          nowMs: 1e16,
        })
      ).resolves.toBeUndefined();
    } finally {
      rawDb.close();
    }
  });
});
