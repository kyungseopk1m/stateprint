import type { Awaitable } from './check.js';

export type RecordId = string | number;

export interface Presence<Id extends RecordId> {
  id: Id;
  present: boolean;
}

// A server can return string IDs even when the selection is a tuple of string literals.
type LookupId<Id extends RecordId> = Id extends string ? string : number;

export interface Lookup<Id extends RecordId> {
  /** Return one explicit presence result for each requested ID. */
  lookup: (ids: readonly Id[]) => Awaitable<readonly Presence<LookupId<Id>>[]>;
  readAll?: never;
  read?: never;
}

export interface List<Id extends RecordId> {
  /** Use only for complete, unfiltered snapshots. */
  readAll: () => Awaitable<readonly Id[]>;
  lookup?: never;
  read?: never;
}

export function uniqueIds<Id extends RecordId>(ids: readonly Id[], source: string): Set<Id> {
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

export function presenceReader<Id extends RecordId>(check: Lookup<Id> | List<Id>, targets: readonly Id[]) {
  const { lookup, readAll } = check;
  if (lookup === undefined && typeof readAll === 'function') {
    return async (phase: string) => uniqueIds(await readAll(), 'readAll() ' + phase);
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
