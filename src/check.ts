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
  /** Confirmation delay, off by default. concurrentEdit can override it for the second save with finalConfirmAfterMs. */
  confirmAfterMs?: number;
}

export type RetryOptions = Pick<CheckOptions, 'timeoutMs' | 'intervalMs' | 'confirmAfterMs'>;

export function milliseconds(name: keyof RetryOptions | 'finalConfirmAfterMs', value: number, min: number) {
  const max = 2_147_483_647;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`${name} must be an integer from ${min} to ${max}.`);
  return value;
}

export function retryOptions({ timeoutMs = 0, intervalMs = 100, confirmAfterMs = 0 }: RetryOptions) {
  return {
    timeoutMs: milliseconds('timeoutMs', timeoutMs, 0),
    intervalMs: milliseconds('intervalMs', intervalMs, 1),
    confirmAfterMs: milliseconds('confirmAfterMs', confirmAfterMs, 0),
  };
}

export function options(check: CheckOptions, fallback: string) {
  const { name = fallback, action } = check;
  if (typeof action !== 'function') throw new TypeError('Provide an action function.');
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('Provide a non-blank name.');
  return { name, action, ...retryOptions(check) };
}

export function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function run<Report extends object>(
  { action, timeoutMs, intervalMs, confirmAfterMs }: Omit<Required<CheckOptions>, 'name'>,
  observe: (attempt: number, deadline: number) => Promise<Report>,
  matches: (report: Report) => boolean,
  checkpointMs = 0,
): Promise<Report> {
  await action();
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    const report = await observe(attempt, deadline);
    if (matches(report)) {
      if (confirmAfterMs === 0) return report;
      let next = attempt + 1;
      let delay = confirmAfterMs;
      if (checkpointMs > 0 && checkpointMs < confirmAfterMs) {
        const due = performance.now() + confirmAfterMs;
        await wait(checkpointMs);
        const sample = await observe(next++, deadline);
        if (!matches(sample)) return { ...sample, firstMatchAttempt: attempt };
        delay = Math.ceil(due - performance.now());
      }
      if (delay > 0) await wait(delay);
      return { ...(await observe(next, deadline)), firstMatchAttempt: attempt };
    }
    if (deadline - performance.now() <= intervalMs) return report;
    await wait(intervalMs);
    // A busy event loop can resume the timer after the deadline.
    if (performance.now() >= deadline) return report;
  }
}
