import { StateprintError } from './error.js';
import { options, run, type CheckOptions } from './check.js';
import { presenceReader, uniqueIds, type List, type Lookup, type RecordId } from './presence.js';

interface Deletion<Id extends RecordId, Guard> {
  removed: readonly Id[];
  /** Protect additional IDs, or all other initial IDs with readAll(). */
  retained?: Guard;
  created?: never;
  saved?: never;
  unchanged?: never;
}

export type RemovalCheck<Id extends RecordId> = CheckOptions &
  (
    | (Lookup<Id> & { expect: Deletion<Id, readonly Id[]> })
    | (List<Id> & { expect: Deletion<NoInfer<Id>, readonly NoInfer<Id>[] | '*'> })
  );

export interface RemovalReport<Id extends RecordId = RecordId> {
  readonly name: string;
  readonly removed: readonly Id[];
  readonly remaining: readonly Id[];
  /** Present only when retained was specified. */
  readonly unexpectedlyRemoved?: readonly Id[];
  /** Number of completed reads after the action. */
  readonly attempts: number;
  /** Present when a confirmation read was made. */
  readonly firstMatchAttempt?: number;
}

export async function verifyRemoval<Id extends RecordId>(
  check: RemovalCheck<Id>,
): Promise<RemovalReport<Id>> {
  const config = options(check, 'Delete records');
  const { name } = config;
  const { removed, retained } = check.expect;
  const selected = uniqueIds<Id>(removed, 'expect.removed');
  if (!selected.size) throw new TypeError('Select at least one ID to remove.');
  const targets = [...selected];
  const keep: Id[] = [];
  if (retained === undefined && Object.hasOwn(check.expect, 'retained')) {
    throw new TypeError("Provide IDs or '*' for expect.retained, or omit it.");
  }
  if (retained === '*') {
    if (typeof check.readAll !== 'function') {
      throw new TypeError("retained: '*' requires readAll().");
    }
  } else if (retained !== undefined) {
    const ids = uniqueIds<Id>(retained, 'expect.retained');
    if (!ids.size) throw new TypeError('Select at least one ID to retain.');
    for (const id of ids) {
      if (selected.has(id)) throw new TypeError('An ID cannot be both removed and retained.');
      keep.push(id);
    }
  }

  const requested = Object.freeze([...targets, ...keep]);
  const read = presenceReader<Id>(check, requested);
  const before = await read('before the action');
  const missing = requested.filter((id) => !before.has(id));
  if (missing.length) {
    throw new StateprintError(
      { name, attempts: 0, removed: [], remaining: targets.filter((id) => before.has(id)) },
      missing,
    );
  }
  if (retained === '*') {
    for (const id of before) if (!selected.has(id)) keep.push(id);
  }

  const matches = (report: RemovalReport<Id>) =>
    !report.remaining.length && !report.unexpectedlyRemoved?.length;
  const report = await run(
    config,
    async (attempts) => {
      const after = await read('after the action');
      return {
        name,
        attempts,
        removed: targets.filter((id) => !after.has(id)),
        remaining: targets.filter((id) => after.has(id)),
        ...(retained !== undefined && { unexpectedlyRemoved: keep.filter((id) => !after.has(id)) }),
      };
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
