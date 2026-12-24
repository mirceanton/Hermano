/** The longest delay a timer can have. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long to wait after the nth failed attempt in a row: 1 second, doubled each time up to `maxMs`, of which a random part of up to half is taken off so that clients don't all return at once. */
export function backoffDelay(attempt: number, maxMs: number, random: () => number = Math.random): number {
  const delay = Math.min(1000 * 2 ** (attempt - 1), maxMs);
  return Math.round(delay * (1 - random() / 2));
}

/** Resolves after `ms`, or rejects with the signal's reason as soon as that aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, Math.min(ms, MAX_TIMER_MS));
    signal.addEventListener("abort", stop, { once: true });
  });
}
