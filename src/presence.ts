import type { Awaitable } from './check.js';

export type RecordId = string | number;

export interface Presence<Id extends RecordId> {
  id: Id;
  present: boolean;
}

// Accept an exact generic ID as well as a server's wider string or number type.
type LookupId<Id extends RecordId> = Id | (Id extends string ? string : number);

export interface Lookup<Id extends RecordId> {
  compare?: never;
  /** Return one explicit presence result for each requested ID. */
  lookup: (ids: readonly Id[]) => Awaitable<readonly Presence<LookupId<Id>>[]>;
  readAll?: never;
  read?: never;
}

export interface IdSnapshot<Id extends RecordId> {
  readonly ids: readonly Id[];
  /** Total records in the collection, not the page size. */
  readonly total: number;
}

export interface List<Id extends RecordId> {
  compare?: never;
  /** Return every ID. Include the server total to catch incomplete reads. */
  readAll: () => Awaitable<readonly Id[] | IdSnapshot<Id>>;
  lookup?: never;
  read?: never;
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

function snapshotIds<Id extends RecordId>(
  snapshot: readonly Id[] | IdSnapshot<Id>,
  source: string,
): Set<Id> {
  if (Array.isArray(snapshot)) return uniqueIds<Id>(snapshot, source);
  if (!snapshot || typeof snapshot !== 'object' || !('ids' in snapshot)) {
    throw new TypeError(`${source} must return an array of IDs or { ids, total }.`);
  }
  const { ids, total } = snapshot;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new TypeError(`${source} requires a nonnegative integer total.`);
  }
  const result = uniqueIds<Id>(ids, source);
  if (result.size !== total) {
    throw new TypeError(`Count mismatch in ${source}. Server total ${total}, received ${result.size}.`);
  }
  return result;
}

export function listReader<Id extends RecordId>(readAll: List<Id>['readAll']) {
  let expectsArray: boolean | undefined;
  return async (phase: string) => {
    const snapshot = await readAll();
    const source = 'readAll() ' + phase;
    const ids = snapshotIds(snapshot, source);
    const isArray = Array.isArray(snapshot);
    expectsArray ??= isArray;
    if (expectsArray !== isArray) {
      throw new TypeError(`${source} must use the same format as the initial read.`);
    }
    return ids;
  };
}

function presenceReader<Id extends RecordId>(
  check: Lookup<Id> | List<Id>,
  targets: readonly Id[],
) {
  const { lookup, readAll } = check;
  if (lookup === undefined && typeof readAll === 'function') {
    return listReader(readAll);
  }
  if (typeof lookup !== 'function' || readAll !== undefined) {
    throw new TypeError('Provide either lookup(ids) or readAll().');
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

export async function readBaseline<Id extends RecordId>(
  check: (Lookup<Id> | List<Id>) & { expect: { retained?: readonly Id[] | '*' } },
  ids: readonly Id[],
  operation: 'created' | 'removed',
) {
  const selected = uniqueIds(ids, 'expect.' + operation);
  if (!selected.size) {
    const verb = operation === 'created' ? 'create' : 'remove';
    throw new TypeError(`Select at least one ID to ${verb}.`);
  }
  const { retained } = check.expect;
  const keep: Id[] = [];
  if (retained === undefined && Object.hasOwn(check.expect, 'retained')) {
    throw new TypeError("Provide IDs or '*' for expect.retained, or omit it.");
  }
  if (retained === '*') {
    if (typeof check.readAll !== 'function') {
      throw new TypeError("retained: '*' requires readAll().");
    }
  } else if (retained !== undefined) {
    for (const id of uniqueIds(retained, 'expect.retained')) {
      if (selected.has(id)) throw new TypeError(`An ID cannot be both ${operation} and retained.`);
      keep.push(id);
    }
    if (!keep.length) throw new TypeError('Select at least one ID to retain.');
  }

  const targets = [...selected];
  const requested = Object.freeze([...targets, ...keep]);
  const read = presenceReader(check, requested);
  const before = await read('before the action');
  const required = operation === 'removed' ? requested : keep;
  const missingBefore = required.filter((id) => !before.has(id));
  if (retained === '*') {
    for (const id of before) if (!selected.has(id)) keep.push(id);
  }

  function retention(after: ReadonlySet<Id>) {
    if (retained === undefined) return {};
    return { unexpectedlyRemoved: keep.filter((id) => !after.has(id)) };
  }
  return { targets, before, missingBefore, read, retention };
}
