import type { D1LikeDatabase } from "./types.js";

export interface DomainPolitenessOptions {
  defaultMinDelayMs?: number;
  minDelayMs?: number;
  maxWaitMs?: number;
}

const MAX_CAS_ATTEMPTS = 12;

/**
 * Enforces per-hostname crawl politeness using D1 `domain_crawl_state`
 * so parallel crawls do not overwhelm small independent sites.
 *
 * Uses atomic `INSERT OR IGNORE` (on first sight) plus compare-and-swap
 * monotonic updates so concurrent workers serialize their slots and
 * `last_fetched_at` never moves backward.
 */
export async function waitForDomainPoliteness(
  d1: D1LikeDatabase,
  targetUrl: string,
  options: DomainPolitenessOptions = {}
): Promise<void> {
  const rawDefault = options.defaultMinDelayMs ?? 1500;
  const effectiveDefaultDelay = Number.isFinite(rawDefault)
    ? Math.max(0, Math.floor(rawDefault))
    : 1500;
  const rawMaxWait = options.maxWaitMs ?? 5000;
  const maxWaitMs = Number.isFinite(rawMaxWait) ? Math.max(0, Math.floor(rawMaxWait)) : 5000;

  let hostname = "";
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return;
  }
  if (!hostname) return;

  const hasExplicitMinDelay = options.minDelayMs != null && Number.isFinite(options.minDelayMs);
  const initialMinDelay = hasExplicitMinDelay
    ? Math.max(0, Math.floor(options.minDelayMs as number))
    : effectiveDefaultDelay;

  let waitMs = 0;
  let lastReservedIso = new Date().toISOString();
  let lastEffectiveMinDelay = initialMinDelay;

  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const row = await d1
      .prepare("SELECT last_fetched_at, min_delay_ms FROM domain_crawl_state WHERE hostname = ?1")
      .bind(hostname)
      .first<{ last_fetched_at: string; min_delay_ms: number }>();

    if (!row) {
      const insertIso = new Date().toISOString();
      const insertRes = await d1
        .prepare(
          `INSERT OR IGNORE INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms)
           VALUES (?1, ?2, ?3)`
        )
        .bind(hostname, insertIso, initialMinDelay)
        .run();
      if (insertRes?.meta?.changes !== 0) {
        return;
      }
      continue;
    }

    const parsedRowDelay = row.min_delay_ms != null ? Number(row.min_delay_ms) : Number.NaN;
    const effectiveMinDelay = hasExplicitMinDelay
      ? initialMinDelay
      : Number.isFinite(parsedRowDelay)
        ? Math.max(0, Math.floor(parsedRowDelay))
        : effectiveDefaultDelay;

    const lastMs = Date.parse(row.last_fetched_at);
    const hasValidLastMs = Number.isFinite(lastMs);
    const nowMs = Date.now();
    const nextSlotMs = hasValidLastMs ? Math.max(nowMs, lastMs + effectiveMinDelay) : nowMs;
    waitMs = Math.max(0, Math.min(maxWaitMs, nextSlotMs - nowMs));
    const reservedAtMs = hasValidLastMs ? Math.max(lastMs, nowMs + waitMs) : nowMs + waitMs;
    const reservedAtIso = new Date(reservedAtMs).toISOString();

    lastReservedIso = reservedAtIso;
    lastEffectiveMinDelay = effectiveMinDelay;

    const casRes = hasExplicitMinDelay
      ? await d1
          .prepare(
            `UPDATE domain_crawl_state
             SET last_fetched_at = ?2, min_delay_ms = ?3
             WHERE hostname = ?1 AND last_fetched_at = ?4`
          )
          .bind(hostname, reservedAtIso, effectiveMinDelay, row.last_fetched_at)
          .run()
      : await d1
          .prepare(
            `UPDATE domain_crawl_state
             SET last_fetched_at = ?2
             WHERE hostname = ?1 AND last_fetched_at = ?3`
          )
          .bind(hostname, reservedAtIso, row.last_fetched_at)
          .run();

    // Succeed if updated (or if a minimal D1 mock omits meta.changes).
    if (casRes?.meta?.changes === undefined || casRes.meta.changes > 0) {
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      return;
    }
  }

  // Fallback under extreme contention: apply a chronological monotonic upsert that never rewinds last_fetched_at.
  const monotonicTsExpr =
    "CASE WHEN julianday(domain_crawl_state.last_fetched_at) >= julianday(excluded.last_fetched_at) THEN domain_crawl_state.last_fetched_at ELSE excluded.last_fetched_at END";
  const fallbackSql = hasExplicitMinDelay
    ? `INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(hostname) DO UPDATE SET
         last_fetched_at = ${monotonicTsExpr},
         min_delay_ms = excluded.min_delay_ms`
    : `INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(hostname) DO UPDATE SET
         last_fetched_at = ${monotonicTsExpr}`;

  await d1.prepare(fallbackSql).bind(hostname, lastReservedIso, lastEffectiveMinDelay).run();

  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

export interface DomainBackoffOptions {
  /** Maximum allowed backoff duration in milliseconds (default 1 hour). */
  maxBackoffMs?: number;
  /** Default `min_delay_ms` written when inserting a new hostname row (default 1500). */
  defaultMinDelayMs?: number;
  /** Optional clock override in epoch milliseconds (default `Date.now()`). */
  nowMs?: number;
}

const DEFAULT_MAX_BACKOFF_MS = 3_600_000;

/**
 * Advances a hostname's `domain_crawl_state.last_fetched_at` forward monotonically
 * by `backoffMs` (for example after parsing an HTTP `Retry-After` header on `429`/`503`).
 * Never rewinds an existing later timestamp.
 */
export async function recordDomainBackoff(
  d1: D1LikeDatabase,
  targetUrl: string,
  backoffMs: number,
  options: DomainBackoffOptions = {}
): Promise<void> {
  if (!Number.isFinite(backoffMs) || backoffMs <= 0) {
    return;
  }

  let hostname = "";
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return;
  }
  if (!hostname) return;

  const rawMaxBackoff = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const maxBackoffMs = Number.isFinite(rawMaxBackoff)
    ? Math.max(0, Math.floor(rawMaxBackoff))
    : DEFAULT_MAX_BACKOFF_MS;
  const clampedBackoffMs = Math.min(maxBackoffMs, Math.floor(backoffMs));
  if (clampedBackoffMs <= 0) return;

  const rawDefaultDelay = options.defaultMinDelayMs ?? 1500;
  const defaultMinDelayMs = Number.isFinite(rawDefaultDelay)
    ? Math.max(0, Math.floor(rawDefaultDelay))
    : 1500;
  const nowMs =
    options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const untilDate = new Date(nowMs + clampedBackoffMs);
  if (Number.isNaN(untilDate.getTime())) {
    return;
  }
  const untilIso = untilDate.toISOString();

  const monotonicTsExpr =
    "CASE WHEN julianday(domain_crawl_state.last_fetched_at) >= julianday(excluded.last_fetched_at) THEN domain_crawl_state.last_fetched_at ELSE excluded.last_fetched_at END";

  await d1
    .prepare(
      `INSERT INTO domain_crawl_state (hostname, last_fetched_at, min_delay_ms)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(hostname) DO UPDATE SET
         last_fetched_at = ${monotonicTsExpr}`
    )
    .bind(hostname, untilIso, defaultMinDelayMs)
    .run();
}
