export interface AdaptivePollIntervalOptions {
  minMins?: number;
  maxMins?: number;
  activeFactor?: number;
  idleFactor?: number;
}

/**
 * Adjusts a source's polling cadence: tightens when new items appear and relaxes when idle.
 */
export function computeAdaptivePollInterval(
  currentMins: number,
  newItemsCount: number,
  options: AdaptivePollIntervalOptions = {}
): number {
  const rawMin = options.minMins ?? 60;
  const rawMax = options.maxMins ?? 720;
  const minMins = Number.isFinite(rawMin) ? Math.max(1, rawMin) : 60;
  const maxMins = Number.isFinite(rawMax) ? Math.max(minMins, rawMax) : Math.max(minMins, 720);
  const activeFactor =
    options.activeFactor !== undefined && Number.isFinite(options.activeFactor)
      ? options.activeFactor
      : 0.85;
  const idleFactor =
    options.idleFactor !== undefined && Number.isFinite(options.idleFactor)
      ? options.idleFactor
      : 1.1;

  if (!Number.isFinite(currentMins)) {
    return minMins;
  }
  const safeCount = Number.isFinite(newItemsCount) ? newItemsCount : 0;

  const rawNext =
    safeCount > 0 ? Math.round(currentMins * activeFactor) : Math.round(currentMins * idleFactor);
  return Math.min(maxMins, Math.max(minMins, rawNext));
}

export interface FailureBackoffOptions {
  maxBackoffMins?: number;
  baseMins?: number;
  maxExponent?: number;
  pauseAfterFailures?: number;
  pausedMode?: string;
}

/**
 * Computes exponential backoff minutes and optional circuit-breaker mode transition after failures.
 */
export function computeFailureBackoff(
  consecutiveFailures: number,
  currentMode: string,
  options: FailureBackoffOptions = {}
): { failures: number; backoffMins: number; nextMode: string } {
  const maxBackoffMins = options.maxBackoffMins ?? 1440 * 7;
  const baseMins = options.baseMins ?? 60;
  const maxExponent = options.maxExponent ?? 7;
  const pauseAfterFailures = options.pauseAfterFailures ?? 10;
  const pausedMode = options.pausedMode ?? "paused_probe";

  const safeFailures =
    Number.isFinite(consecutiveFailures) && consecutiveFailures >= 0
      ? Math.floor(consecutiveFailures)
      : 0;
  const failures = safeFailures + 1;
  const backoffMins = Math.min(maxBackoffMins, baseMins * 2 ** Math.min(failures, maxExponent));
  const nextMode = failures >= pauseAfterFailures ? pausedMode : currentMode;
  return { failures, backoffMins, nextMode };
}
