import { options, run, type Awaitable, type CheckOptions } from './check.js';

export type RecordId = string | number;

export interface Presence<Id extends RecordId> {
  id: Id;
  present: boolean;
}

// A server can return string IDs even when the selection is a tuple of string literals.
type LookupId<Id extends RecordId> = Id extends string ? string : number;

export type RemovalCheck<Id extends RecordId> = CheckOptions &
  (
    | {
        /** Return one explicit presence result for each requested ID. */
        lookup: (ids: readonly Id[]) => Awaitable<readonly Presence<LookupId<Id>>[]>;
        readAll?: never;
        expect: { removed: readonly Id[] };
      }
    | {
        /** Use only for complete, unfiltered snapshots. */
        readAll: () => Awaitable<readonly Id[]>;
        lookup?: never;
        expect: { removed: readonly NoInfer<Id>[] };
      }
  );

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

function removalReader<Id extends RecordId>(check: RemovalCheck<Id>, targets: readonly Id[]) {
  const { lookup, readAll } = check;
  if (lookup === undefined && typeof readAll === 'function') {
    return async (phase: string) => uniqueIds(await readAll(), 'readAll() ' + phase);
  }
  if (typeof lookup !== 'function' || readAll !== undefined) {
    throw new TypeError('Provide lookup(ids) or readAll() for a deletion.');
  }

  const requested = new Set(targets);
  return async (phase: string) => {
    const rows = await lookup(targets);
    const seen = new Set<Id>();
    const present = new Set<Id>();
    if (!Array.isArray(rows)) throw new TypeError('lookup() must return an array.');
    for (const row of rows) {
      const { id, present: exists } = row ?? {};
      if (!requested.has(id) || seen.has(id) || typeof exists !== 'boolean') {
        throw new TypeError(`lookup() ${phase} must return one { id, present } per requested ID.`);
      }
      seen.add(id);
      if (exists) present.add(id);
    }
    if (seen.size !== requested.size) {
      throw new TypeError(
        `Incomplete lookup() ${phase}. Expected ${requested.size} IDs, got ${seen.size}.`,
      );
    }
    return present;
  };
}

async function verify<Id extends RecordId>(check: RemovalCheck<Id>): Promise<RemovalReport<Id>> {
  const config = options(check, 'Delete records');
  const { name } = config;
  const targets = Object.freeze([...uniqueIds<Id>(check.expect?.removed, 'expect.removed')]);
  if (!targets.length) throw new TypeError('Select at least one ID to remove.');
  const read = removalReader(check, targets);
  const before = await read('before the action');
  const missing = targets.filter((id) => !before.has(id));
  if (missing.length) {
    throw new StateprintError(
      { name, attempts: 0, removed: [], remaining: targets.filter((id) => before.has(id)) },
      missing,
    );
  }

  const report = await run(
    config,
    async (attempts) => {
      const after = await read('after the action');
      return {
        name,
        attempts,
        removed: targets.filter((id) => !after.has(id)),
        remaining: targets.filter((id) => after.has(id)),
      };
    },
    (snapshot) => snapshot.remaining.length === 0,
  );
  if (report.remaining.length) throw new StateprintError(report);
  return report;
}

export const stateprint = { verify };
