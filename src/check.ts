export type Awaitable<T> = T | Promise<T>;

export interface CheckOptions {
  /** Shown in failure messages. */
  name?: string;
  /** Run the write and wait for the app to finish. Called at most once. */
  action: () => void | Promise<unknown>;
  /** Time to start retries after the action. The first read always runs. Defaults to 0. */
  timeoutMs?: number;
  /** Retry delay in milliseconds. Must fit before the deadline. Defaults to 100. */
  intervalMs?: number;
  /** Delay before confirming a match. concurrentEdit also rechecks final mismatches. Off by default. */
  confirmAfterMs?: number;
}

export function options(check: CheckOptions, fallback: string) {
  const { name = fallback, action, timeoutMs = 0, intervalMs = 100, confirmAfterMs = 0 } = check;
  if (typeof action !== 'function') throw new TypeError('Provide an action function.');
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('Provide a non-blank name.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be an integer from 0 to 2147483647.');
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
    throw new RangeError('intervalMs must be an integer from 1 to 2147483647.');
  }
  if (
    !Number.isSafeInteger(confirmAfterMs) ||
    confirmAfterMs < 0 ||
    confirmAfterMs > 2_147_483_647
  ) {
    throw new RangeError('confirmAfterMs must be an integer from 0 to 2147483647.');
  }
  return { name, action, timeoutMs, intervalMs, confirmAfterMs };
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function run<Report extends object>(
  { action, timeoutMs, intervalMs, confirmAfterMs }: Required<CheckOptions>,
  observe: (attempt: number) => Promise<Report>,
  matches: (report: Report) => boolean,
): Promise<Report> {
  await action();
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    const report = await observe(attempt);
    if (matches(report)) {
      if (confirmAfterMs === 0) return report;
      await wait(confirmAfterMs);
      return { ...(await observe(attempt + 1)), firstMatchAttempt: attempt };
    }
    if (deadline - performance.now() <= intervalMs) return report;
    await wait(intervalMs);
    // A busy event loop can resume the timer after the deadline.
    if (performance.now() >= deadline) return report;
  }
}
