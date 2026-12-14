const MIN_INTERVAL_MS = 150;
const WRITE_WINDOW_MS = 10_000;
const MAX_WRITES_PER_WINDOW = 80;
const defaultWriteLedger: number[] = [];
const pendingHistoryWrites = new Set<() => void>();

export function resetDefaultHistoryBudgetForTests(): void {
  defaultWriteLedger.length = 0;
}

export function cancelPendingHistoryWrites(): void {
  for (const cancel of pendingHistoryWrites) cancel();
}

export interface SafeUrlHistoryOptions {
  minIntervalMs?: number;
  maxWritesPerWindow?: number;
  now?: () => number;
  /** Instances sharing a ledger must use clocks with the same time origin. */
  ledger?: number[];
}

export function createSafeUrlHistory({
  minIntervalMs = MIN_INTERVAL_MS,
  maxWritesPerWindow = MAX_WRITES_PER_WINDOW,
  now = () => performance.now(),
  ledger: writes = defaultWriteLedger,
}: SafeUrlHistoryOptions = {}) {
  const budget = Number.isFinite(maxWritesPerWindow)
    ? Math.max(
        1,
        Math.min(MAX_WRITES_PER_WINDOW, Math.floor(maxWritesPerWindow)),
      )
    : MAX_WRITES_PER_WINDOW;
  const configuredInterval = Number.isFinite(minIntervalMs)
    ? Math.max(0, minIntervalMs)
    : MIN_INTERVAL_MS;
  let pending:
    | {
        url: string;
        from: string;
        dueAt: number;
        interval: number;
        retried: boolean;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastWriteAt = -Infinity;
  let cooldownUntil = -Infinity;
  let successfulWrites = 0;
  let failedWrites = 0;
  let disposed = false;

  function prune(time: number) {
    const cutoff = time - WRITE_WINDOW_MS;
    let expired = 0;
    while (expired < writes.length && writes[expired] <= cutoff) expired++;
    if (expired) writes.splice(0, expired);
  }

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delayMs: number) {
    timer = setTimeout(commit, delayMs);
  }

  function cancel() {
    clearTimer();
    pending = undefined;
    pendingHistoryWrites.delete(cancel);
  }

  function dispose() {
    disposed = true;
    cancel();
    cooldownUntil = -Infinity;
  }

  function commit() {
    clearTimer();
    if (disposed || !pending || typeof window === "undefined") return;

    const target = pending;
    const { from, url, dueAt, interval } = target;
    if (from !== window.location.href) {
      cancel();
      return;
    }

    const time = now();
    prune(time);
    const budgetAt =
      writes.length >= budget
        ? writes[writes.length - budget] + WRITE_WINDOW_MS
        : -Infinity;
    const readyAt = Math.max(
      dueAt,
      lastWriteAt + interval,
      budgetAt,
      cooldownUntil,
    );
    if (readyAt > time) {
      schedule(Math.min(Math.ceil(readyAt - time), 2_147_483_647));
      return;
    }

    try {
      window.history.replaceState(window.history.state, "", url);
      cancel();
      writes.push(time);
      lastWriteAt = time;
      successfulWrites++;
    } catch (error) {
      failedWrites++;
      if ((error as { name?: string } | null)?.name === "SecurityError") {
        cooldownUntil = time + WRITE_WINDOW_MS;
        if (!target.retried) {
          target.retried = true;
          schedule(WRITE_WINDOW_MS);
        }
      } else {
        cancel();
      }
    }
  }

  function replace(nextUrl: string, intervalMs = minIntervalMs) {
    if (disposed || typeof window === "undefined") return;
    const from = window.location.href;
    let url: string;
    try {
      url = new URL(nextUrl, from).href;
    } catch {
      return;
    }
    if (url === from) {
      cancel();
      return;
    }
    if (pending?.url === url && pending.from === from) {
      if (timer === undefined) commit();
      return;
    }

    const interval = Math.max(
      configuredInterval,
      Number.isFinite(intervalMs) ? intervalMs : configuredInterval,
    );
    pending = { url, from, dueAt: now() + interval, interval, retried: false };
    pendingHistoryWrites.add(cancel);
    commit();
  }

  function hasPending() {
    return pending !== undefined;
  }

  return {
    replace,
    hasPending,
    flush() {
      if (pending) pending.dueAt = -Infinity;
      commit();
    },
    cancel,
    dispose,
    getStats() {
      const time = now();
      prune(time);
      return {
        pending: hasPending(),
        writesInWindow: writes.length,
        successfulWrites,
        failedWrites,
        cooldownRemainingMs: Math.max(0, cooldownUntil - time),
      };
    },
  };
}

const browserHistory = createSafeUrlHistory();

export const safeShallowReplaceUrl = Object.assign(
  (nextUrl: string, minIntervalMs = MIN_INTERVAL_MS) =>
    browserHistory.replace(nextUrl, minIntervalMs),
  {
    flush: browserHistory.flush,
    cancel: browserHistory.cancel,
    dispose: browserHistory.dispose,
    getStats: browserHistory.getStats,
    hasPending: browserHistory.hasPending,
  },
);

export default safeShallowReplaceUrl;
