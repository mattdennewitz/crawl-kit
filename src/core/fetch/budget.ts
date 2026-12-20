import type { FetchRequest, FetchResponse, Fetcher } from "./fetcher.js";

export class DailyBudgetExhaustedError extends Error {
  readonly service: string;
  readonly limit: number;

  constructor(service: string, limit: number) {
    super(`Daily ${service} budget exhausted (limit=${limit})`);
    this.name = "DailyBudgetExhaustedError";
    this.service = service;
    this.limit = limit;
  }
}

export interface DailyBudgetStore {
  /**
   * Attempts to atomically consume up to `count` credits for `service` on `budgetDate`
   * (YYYY-MM-DD UTC) within `limit`.
   *
   * Return either:
   * - `number`: the exact number of credits granted (`0` when exhausted; supports partial grants), or
   * - `boolean`: `true` if all `count` credits were granted, `false` otherwise.
   */
  consume(
    service: string,
    limit: number,
    count: number,
    budgetDate: string
  ): Promise<boolean | number>;

  /**
   * Optional refund callback for returning unused credits on error (invoked directly when
   * `reserveChunkSize <= 1` or when a UTC date rolls over before the error occurs).
   */
  refund?(service: string, count: number, budgetDate: string): Promise<void>;
}

export interface WrapWithDailyBudgetOptions {
  service: string;
  limit: number;
  store: DailyBudgetStore;
  /** Credits reserved per backing-store call for isolate-level batching (default `10`). Set to `1` to disable local pooling. */
  reserveChunkSize?: number;
  /**
   * Optional scope identifier sharing the isolate-level credit pool across distinct `store`
   * object instances (e.g. a database connection key or tenant ID). When omitted, pooling is
   * isolated per `store` instance via a `WeakMap`.
   */
  cacheScopeKey?: string;
  /** Optional clock returning epoch ms (defaults to `Date.now`). */
  now?: () => number;
  /** Predicate controlling whether an error thrown by `inner.fetch` refunds the credit (default `() => true`). */
  shouldRefundOnError?: (error: unknown) => boolean;
}

interface PoolState {
  credits: Map<string, number>;
  inFlight: Map<string, Promise<boolean>>;
}

const DEFAULT_RESERVE_CHUNK = 10;

const scopedPoolState: PoolState = {
  credits: new Map<string, number>(),
  inFlight: new Map<string, Promise<boolean>>(),
};

const storePoolStates = new WeakMap<DailyBudgetStore, PoolState>();

function getPoolState(store: DailyBudgetStore, cacheScopeKey?: string): PoolState {
  if (cacheScopeKey !== undefined) {
    return scopedPoolState;
  }
  let state = storePoolStates.get(store);
  if (!state) {
    state = {
      credits: new Map<string, number>(),
      inFlight: new Map<string, Promise<boolean>>(),
    };
    storePoolStates.set(store, state);
  }
  return state;
}

function currentUtcDate(now: () => number): string {
  return new Date(now()).toISOString().slice(0, 10);
}

function buildCacheKey(service: string, date: string, cacheScopeKey?: string): string {
  return cacheScopeKey !== undefined ? `${cacheScopeKey}|${service}|${date}` : `${service}|${date}`;
}

function evictStaleDates(credits: Map<string, number>, today: string): void {
  const suffix = `|${today}`;
  for (const key of credits.keys()) {
    if (!key.endsWith(suffix)) {
      credits.delete(key);
    }
  }
}

function normalizeGrantedCount(result: boolean | number, requested: number): number {
  if (typeof result === "boolean") {
    return result ? requested : 0;
  }
  if (!Number.isFinite(result) || result <= 0) {
    return 0;
  }
  return Math.min(requested, Math.floor(result));
}

function refillCredits(
  pool: PoolState,
  store: DailyBudgetStore,
  service: string,
  limit: number,
  chunkSize: number,
  today: string,
  cacheKey: string
): Promise<boolean> {
  const existing = pool.inFlight.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    const chunk = Math.min(chunkSize, Math.max(1, limit));
    const firstResult = await store.consume(service, limit, chunk, today);
    const firstGranted = normalizeGrantedCount(firstResult, chunk);
    if (firstGranted > 0) {
      pool.credits.set(cacheKey, (pool.credits.get(cacheKey) ?? 0) + firstGranted);
      return true;
    }

    // If the backing store only supports all-or-nothing boolean chunks, fall back to 1 credit
    // so the final <chunk credits of the daily limit are still usable.
    if (chunk > 1 && typeof firstResult === "boolean") {
      const singleResult = await store.consume(service, limit, 1, today);
      const singleGranted = normalizeGrantedCount(singleResult, 1);
      if (singleGranted > 0) {
        pool.credits.set(cacheKey, (pool.credits.get(cacheKey) ?? 0) + singleGranted);
        return true;
      }
    }

    return false;
  })().finally(() => {
    if (pool.inFlight.get(cacheKey) === task) {
      pool.inFlight.delete(cacheKey);
    }
  });

  pool.inFlight.set(cacheKey, task);
  return task;
}

/**
 * Wraps a `Fetcher` with daily credit accounting, isolate-level batched credit reservation,
 * in-flight refill coalescing, and automatic refund on fetch error.
 *
 * Throws `DailyBudgetExhaustedError` when no credits remain for the current UTC date.
 */
export function wrapWithDailyBudget(inner: Fetcher, options: WrapWithDailyBudgetOptions): Fetcher {
  const { service, store, cacheScopeKey } = options;
  const safeLimit = Number.isFinite(options.limit) ? Math.floor(options.limit) : 0;
  const chunkSize =
    options.reserveChunkSize !== undefined && Number.isFinite(options.reserveChunkSize)
      ? Math.max(1, Math.floor(options.reserveChunkSize))
      : DEFAULT_RESERVE_CHUNK;
  const now = options.now ?? Date.now;
  const shouldRefundOnError = options.shouldRefundOnError ?? (() => true);
  const pool = getPoolState(store, cacheScopeKey);

  const reserveCredit = async (): Promise<string | null> => {
    if (safeLimit <= 0) {
      return null;
    }

    if (chunkSize <= 1) {
      const today = currentUtcDate(now);
      const granted = normalizeGrantedCount(await store.consume(service, safeLimit, 1, today), 1);
      return granted > 0 ? today : null;
    }

    while (true) {
      const today = currentUtcDate(now);
      evictStaleDates(pool.credits, today);
      const cacheKey = buildCacheKey(service, today, cacheScopeKey);
      const available = pool.credits.get(cacheKey) ?? 0;
      if (available > 0) {
        pool.credits.set(cacheKey, available - 1);
        return today;
      }

      const refilled = await refillCredits(
        pool,
        store,
        service,
        safeLimit,
        chunkSize,
        today,
        cacheKey
      );
      if (!refilled) {
        return null;
      }
    }
  };

  const refundCredit = async (reservedDate: string): Promise<void> => {
    const today = currentUtcDate(now);
    if (chunkSize > 1 && today === reservedDate) {
      evictStaleDates(pool.credits, today);
      const cacheKey = buildCacheKey(service, today, cacheScopeKey);
      pool.credits.set(cacheKey, (pool.credits.get(cacheKey) ?? 0) + 1);
      return;
    }
    if (store.refund) {
      await store.refund(service, 1, reservedDate).catch(() => {});
    }
  };

  return {
    capabilities: inner.capabilities,
    supportedTiers: inner.supportedTiers,
    async fetch(request: FetchRequest): Promise<FetchResponse> {
      const reservedDate = await reserveCredit();
      if (!reservedDate) {
        throw new DailyBudgetExhaustedError(service, safeLimit);
      }
      try {
        return await inner.fetch(request);
      } catch (err) {
        if (shouldRefundOnError(err)) {
          await refundCredit(reservedDate);
        }
        throw err;
      }
    },
  };
}
