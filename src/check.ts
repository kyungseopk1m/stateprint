export type Awaitable<T> = T | Promise<T>;

export interface CheckOptions {
  /** Shown in failure messages. */
  name?: string;
  /** Run the write and wait for the app to finish. Called at most once. */
  action: () => void | Promise<unknown>;
  /** How long to retry mismatches after the action. The default is a single read. */
  timeoutMs?: number;
  /** Milliseconds between reads. Defaults to 100. */
  intervalMs?: number;
}

export function options(check: CheckOptions, fallback: string) {
  const { name = fallback, action, timeoutMs = 0, intervalMs = 100 } = check;
  if (typeof action !== 'function') throw new TypeError('Provide an action function.');
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('Provide a non-blank name.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be an integer from 0 to 2147483647.');
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
    throw new RangeError('intervalMs must be an integer from 1 to 2147483647.');
  }
  return { name, action, timeoutMs, intervalMs };
}

export async function run<Report>(
  { action, timeoutMs, intervalMs }: Required<CheckOptions>,
  observe: (attempt: number) => Promise<Report>,
  matches: (report: Report) => boolean,
): Promise<Report> {
  await action();
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    const report = await observe(attempt);
    const left = deadline - performance.now();
    if (matches(report) || left <= 0) return report;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, left)));
  }
}
