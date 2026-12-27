export type RecordId = string | number;

export interface RemovalCheck<Id extends RecordId> {
  /** Shown in failure messages. */
  name?: string;
  /** Fetch a fresh, complete set of IDs. Throw if the read fails. */
  read: () => readonly Id[] | Promise<readonly Id[]>;
  /** Run the write and wait for the app to report its outcome. Called at most once. */
  action: () => void | Promise<unknown>;
  expect: { removed: readonly NoInfer<Id>[] };
  /** How long to retry mismatches after the action. Defaults to a single read. */
  timeoutMs?: number;
  /** Milliseconds between reads. Defaults to 100. */
  intervalMs?: number;
}

export interface RemovalReport<Id extends RecordId = RecordId> {
  readonly name: string;
  readonly removed: readonly Id[];
  readonly remaining: readonly Id[];
  /** Number of completed reads after the action. */
  readonly attempts: number;
}

export class StateprintError extends Error {
  readonly code: 'MISSING_BEFORE' | 'NOT_REMOVED' | 'PARTIAL_REMOVAL';

  constructor(
    readonly report: RemovalReport,
    readonly missingBefore: readonly RecordId[] = [],
  ) {
    const { name, removed, remaining } = report;
    const skipped = missingBefore.length > 0;
    const message = skipped
      ? `Action skipped. Already absent: ${JSON.stringify(missingBefore)}`
      : [
          `Expected ${removed.length + remaining.length} deletions, observed ${removed.length}.`,
          `Still present: ${JSON.stringify(remaining)}`,
          `Removed: ${JSON.stringify(removed)}`,
        ].join('\n');
    super(`${name}\n${message}`);
    this.name = 'StateprintError';
    this.code = skipped
      ? 'MISSING_BEFORE'
      : removed.length === 0
        ? 'NOT_REMOVED'
        : 'PARTIAL_REMOVAL';
  }
}

function uniqueIds<Id extends RecordId>(ids: readonly Id[], source: string): Set<Id> {
  if (!Array.isArray(ids)) throw new TypeError(`${source} must be an array of IDs.`);
  const result = new Set<Id>();
  for (const id of ids) {
    if (typeof id === 'string' ? id.trim() === '' : !Number.isSafeInteger(id)) {
      throw new TypeError(`${source} must contain only non-blank strings or safe integers.`);
    }
    if (result.has(id)) throw new TypeError(`${source} contains a duplicate ID.`);
    result.add(id);
  }
  return result;
}

async function verify<Id extends RecordId>(check: RemovalCheck<Id>): Promise<RemovalReport<Id>> {
  const { name = 'Delete records', read, action, expect, timeoutMs = 0, intervalMs = 100 } = check;
  if (typeof read !== 'function' || typeof action !== 'function') {
    throw new TypeError('Provide read and action functions.');
  }
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('Provide a non-blank name.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be an integer from 0 to 2147483647.');
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
    throw new RangeError('intervalMs must be an integer from 1 to 2147483647.');
  }

  // Capture the selection before any callback can mutate its backing array.
  const targets = [...uniqueIds<Id>(expect?.removed, 'expect.removed')];
  if (!targets.length) throw new TypeError('Select at least one ID to remove.');
  const before = uniqueIds(await read(), 'read() before the action');
  const missing = targets.filter((id) => !before.has(id));
  if (missing.length) {
    throw new StateprintError(
      {
        name,
        attempts: 0,
        removed: [],
        remaining: targets.filter((id) => before.has(id)),
      },
      missing,
    );
  }

  await action();
  const deadline = performance.now() + timeoutMs;
  for (let attempts = 1; ; attempts++) {
    const after = uniqueIds(await read(), 'read() after the action');
    const report = {
      name,
      attempts,
      removed: targets.filter((id) => !after.has(id)),
      remaining: targets.filter((id) => after.has(id)),
    };
    if (!report.remaining.length) return report;
    const left = deadline - performance.now();
    if (left <= 0) throw new StateprintError(report);
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, left)));
  }
}

export const stateprint = { verify };
