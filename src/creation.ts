import { StateprintError } from './error.js';
import { options, run, type CheckOptions } from './check.js';
import { readBaseline, type List, type Lookup, type RecordId } from './presence.js';

interface Creation<Id extends RecordId, Guard> {
  /** IDs or unique keys known before the write. Each must start absent. */
  created: readonly Id[];
  removed?: never;
  /** Protect existing IDs, or all initial IDs with readAll(). */
  retained?: Guard;
  saved?: never;
  unchanged?: never;
}

export type CreationCheck<Id extends RecordId> = CheckOptions &
  (
    | (Lookup<Id> & { expect: Creation<Id, readonly Id[]> })
    | (List<Id> & { expect: Creation<NoInfer<Id>, readonly NoInfer<Id>[] | '*'> })
  );

export interface CreationReport<Id extends RecordId = RecordId> {
  readonly name: string;
  readonly created: readonly Id[];
  readonly missing: readonly Id[];
  /** Nonempty only when the action was skipped. */
  readonly alreadyPresent: readonly Id[];
  /** Present after a write only when retained was specified. */
  readonly unexpectedlyRemoved?: readonly Id[];
  readonly attempts: number;
  readonly firstMatchAttempt?: number;
}

export async function verifyCreation<Id extends RecordId>(
  check: CreationCheck<Id>,
): Promise<CreationReport<Id>> {
  const config = options(check, 'Create records');
  const { name } = config;
  const { targets, before, missingBefore, read, retention } = await readBaseline<Id>(
    check, check.expect.created, 'created',
  );
  const alreadyPresent = targets.filter((id) => before.has(id));
  if (alreadyPresent.length || missingBefore.length) {
    throw new StateprintError(
      {
        name,
        attempts: 0,
        alreadyPresent,
        created: [],
        missing: targets.filter((id) => !before.has(id)),
      },
      missingBefore,
    );
  }

  const matches = (report: CreationReport<Id>) =>
    !report.missing.length && !report.unexpectedlyRemoved?.length;
  const report = await run(
    config,
    async (attempts) => {
      const after = await read('after the action');
      return {
        name,
        attempts,
        alreadyPresent,
        created: targets.filter((id) => after.has(id)),
        missing: targets.filter((id) => !after.has(id)),
        ...retention(after),
      };
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
