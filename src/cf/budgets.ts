import type { DailyBudgetStore } from "../core/fetch/budget.js";
import type { D1LikeDatabase } from "./types.js";

export async function consumeDailyBudget(
  d1: D1LikeDatabase,
  service: string,
  limit: number,
  budgetDate = new Date().toISOString().slice(0, 10)
): Promise<boolean> {
  const safeLimit = Math.floor(limit);
  if (!Number.isFinite(limit) || safeLimit <= 0) {
    return false;
  }

  await d1
    .prepare(
      "INSERT OR IGNORE INTO daily_budgets (budget_date, service, used_count, limit_count) VALUES (?1, ?2, 0, ?3)"
    )
    .bind(budgetDate, service, safeLimit)
    .run();

  const res = await d1
    .prepare(
      `UPDATE daily_budgets
       SET used_count = used_count + 1, limit_count = ?3
       WHERE budget_date = ?1 AND service = ?2 AND used_count < ?3`
    )
    .bind(budgetDate, service, safeLimit)
    .run();

  return (res.meta?.changes ?? 0) > 0;
}

export async function refundDailyBudget(
  d1: D1LikeDatabase,
  service: string,
  budgetDate = new Date().toISOString().slice(0, 10)
): Promise<void> {
  await d1
    .prepare(
      `UPDATE daily_budgets
       SET used_count = MAX(0, used_count - 1)
       WHERE budget_date = ?1 AND service = ?2 AND used_count > 0`
    )
    .bind(budgetDate, service)
    .run();
}

export async function consumeDailyBudgetBatch(
  d1: D1LikeDatabase,
  service: string,
  requestedCount: number,
  limit: number,
  budgetDate = new Date().toISOString().slice(0, 10)
): Promise<number> {
  if (!Number.isFinite(requestedCount) || !Number.isFinite(limit)) {
    return 0;
  }
  const safeRequested = Math.floor(requestedCount);
  const safeLimit = Math.floor(limit);
  if (safeRequested <= 0 || safeLimit <= 0) {
    return 0;
  }

  await d1
    .prepare(
      "INSERT OR IGNORE INTO daily_budgets (budget_date, service, used_count, limit_count) VALUES (?1, ?2, 0, ?3)"
    )
    .bind(budgetDate, service, safeLimit)
    .run();

  // Fast path: reserve the entire batch in 1 atomic UPDATE
  const fastRes = await d1
    .prepare(
      `UPDATE daily_budgets
       SET used_count = used_count + ?4, limit_count = ?3
       WHERE budget_date = ?1 AND service = ?2 AND used_count + ?4 <= ?3`
    )
    .bind(budgetDate, service, safeLimit, safeRequested)
    .run();

  if ((fastRes.meta?.changes ?? 0) > 0) {
    return safeRequested;
  }

  // Partial-grant fallback when remaining budget is < requestedCount (bounded retries)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await d1
      .prepare(
        "SELECT used_count FROM daily_budgets WHERE budget_date = ?1 AND service = ?2 LIMIT 1"
      )
      .bind(budgetDate, service)
      .first<{ used_count: number }>();

    const usedCount = Number(row?.used_count ?? 0);
    const remaining = Math.min(safeRequested, Math.max(0, safeLimit - usedCount));
    if (remaining <= 0) {
      return 0;
    }

    const partialRes = await d1
      .prepare(
        `UPDATE daily_budgets
         SET used_count = used_count + ?4, limit_count = ?3
         WHERE budget_date = ?1 AND service = ?2 AND used_count + ?4 <= ?3`
      )
      .bind(budgetDate, service, safeLimit, remaining)
      .run();

    if ((partialRes.meta?.changes ?? 0) > 0) {
      return remaining;
    }
  }

  return 0;
}

export async function refundDailyBudgetBatch(
  d1: D1LikeDatabase,
  service: string,
  count: number,
  budgetDate = new Date().toISOString().slice(0, 10)
): Promise<void> {
  if (!Number.isFinite(count)) {
    return;
  }
  const safeCount = Math.floor(count);
  if (safeCount <= 0) {
    return;
  }
  await d1
    .prepare(
      `UPDATE daily_budgets
       SET used_count = MAX(0, used_count - ?3)
       WHERE budget_date = ?1 AND service = ?2 AND used_count > 0`
    )
    .bind(budgetDate, service, safeCount)
    .run();
}

/**
 * Returns the recorded budget usage and limit for a service on a given date, or `null` if none exists.
 */
export async function getDailyBudgetUsage(
  d1: D1LikeDatabase,
  service: string,
  budgetDate = new Date().toISOString().slice(0, 10)
): Promise<{ usedCount: number; limitCount: number } | null> {
  const row = await d1
    .prepare(
      "SELECT used_count, limit_count FROM daily_budgets WHERE budget_date = ?1 AND service = ?2 LIMIT 1"
    )
    .bind(budgetDate, service)
    .first<{ used_count: number; limit_count: number }>();

  if (!row) {
    return null;
  }

  return {
    usedCount: Number(row.used_count),
    limitCount: Number(row.limit_count),
  };
}

/**
 * Adapts a D1 database into a `DailyBudgetStore` compatible with `wrapWithDailyBudget`.
 */
export function createD1DailyBudgetStore(d1: D1LikeDatabase): DailyBudgetStore {
  return {
    consume(service, limit, count, budgetDate) {
      return consumeDailyBudgetBatch(d1, service, count, limit, budgetDate);
    },
    refund(service, count, budgetDate) {
      return refundDailyBudgetBatch(d1, service, count, budgetDate);
    },
  };
}
