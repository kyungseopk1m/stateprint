import { StateprintError } from './error.js';
import { options, run, type CheckOptions } from './check.js';
import { readBaseline, type List, type Lookup, type RecordId } from './presence.js';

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
  /** Present after a write only when retained was specified. */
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
  const { targets, before, missingBefore, read, retention } = await readBaseline<Id>(
    check, check.expect.removed, 'removed',
  );
  if (missingBefore.length) {
    throw new StateprintError(
      { name, attempts: 0, removed: [], remaining: targets.filter((id) => before.has(id)) },
      missingBefore,
    );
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
        ...retention(after),
      };
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
