import { StateprintError } from './error.js';
import { options, run, type CheckOptions } from './check.js';
import { presenceReader, uniqueIds, type List, type Lookup, type RecordId } from './presence.js';

interface Creation<Id extends RecordId> {
  /** IDs or unique keys known before the write. Each must start absent. */
  created: readonly Id[];
  removed?: never;
  retained?: never;
  saved?: never;
  unchanged?: never;
}

export type CreationCheck<Id extends RecordId> = CheckOptions &
  (
    | (Lookup<Id> & { expect: Creation<Id> })
    | (List<Id> & { expect: Creation<NoInfer<Id>> })
  );

export interface CreationReport<Id extends RecordId = RecordId> {
  readonly name: string;
  readonly created: readonly Id[];
  readonly missing: readonly Id[];
  /** Nonempty only when the action was skipped. */
  readonly alreadyPresent: readonly Id[];
  readonly attempts: number;
  readonly firstMatchAttempt?: number;
}

export async function verifyCreation<Id extends RecordId>(
  check: CreationCheck<Id>,
): Promise<CreationReport<Id>> {
  const config = options(check, 'Create records');
  const { name } = config;
  const targets = Object.freeze([...uniqueIds<Id>(check.expect.created, 'expect.created')]);
  if (!targets.length) throw new TypeError('Select at least one ID to create.');
  const read = presenceReader<Id>(check, targets);
  const before = await read('before the action');
  const alreadyPresent = targets.filter((id) => before.has(id));
  if (alreadyPresent.length) {
    throw new StateprintError({
      name,
      attempts: 0,
      alreadyPresent,
      created: [],
      missing: targets.filter((id) => !before.has(id)),
    });
  }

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
      };
    },
    (snapshot) => !snapshot.missing.length,
  );
  if (report.missing.length) throw new StateprintError(report);
  return report;
}
