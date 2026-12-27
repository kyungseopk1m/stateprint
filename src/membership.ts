import { options, run, type CheckOptions } from './check.js';
import { StateprintError } from './error.js';
import { listReader, type List, type RecordId } from './presence.js';

export type MembershipCheck<Id extends RecordId> = CheckOptions & List<Id> & {
  expect: {
    /** The complete collection must contain exactly the original IDs, in any order. */
    unchanged: '*';
    created?: never;
    removed?: never;
    retained?: never;
    saved?: never;
  };
};

export interface MembershipReport<Id extends RecordId = RecordId> {
  readonly name: string;
  readonly attempts: number;
  readonly firstMatchAttempt?: number;
  readonly unexpectedlyAdded: readonly Id[];
  readonly unexpectedlyRemoved: readonly Id[];
}

export async function verifyMembership<Id extends RecordId>(
  check: MembershipCheck<Id>,
): Promise<MembershipReport<Id>> {
  const config = options(check, 'Check collection');
  if (check.expect.unchanged !== '*' || typeof check.readAll !== 'function' || check.lookup !== undefined) {
    throw new TypeError("To check collection membership, provide readAll() and expect.unchanged: '*'.");
  }
  const read = listReader(check.readAll);
  const before = await read('before the action');
  const matches = (report: MembershipReport<Id>) =>
    !report.unexpectedlyAdded.length && !report.unexpectedlyRemoved.length;
  const report = await run(
    config,
    async (attempts) => {
      const after = await read('after the action');
      return {
        name: config.name,
        attempts,
        unexpectedlyAdded: [...after].filter((id) => !before.has(id)),
        unexpectedlyRemoved: [...before].filter((id) => !after.has(id)),
      };
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
