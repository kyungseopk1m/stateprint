import { options, run, type Awaitable, type CheckOptions } from './check.js';
import { StateprintError } from './error.js';
import { jsonKey } from './json.js';

export type FieldValue = string | number | boolean | null;
export type JsonValue = FieldValue | readonly JsonValue[] | { readonly [key: string]: JsonValue };

// Check an array-valued property and its items in the same step.
type ItemOf<T> = T extends readonly (infer Item)[] ? Item : T;

// Check each union member. A child can fit its parent's type and still add
// a Date, so assignability cannot tell us when to stop. Bound the depth
// for recursive interfaces and let jsonKey validate the actual values.
type NonJson<T, Depth extends unknown[] = []> =
  0 extends (1 & T) ? never : // Untyped API responses are validated at runtime.
  T extends FieldValue ? never :
  T extends (...args: never[]) => unknown ? T :
  Depth['length'] extends 16 ? never :
  T extends readonly (infer Item)[] ? NonJson<Item, [...Depth, 0]> :
  // Check properties before combining their results so any[] cannot hide a sibling.
  T extends object ? {
    [K in keyof T]-?: NonJson<ItemOf<Required<T>[K]>, [...Depth, 0]>;
  }[keyof T] :
  T;

type Comparable<T, Json extends boolean> = Json extends true
  ? [NonJson<T>] extends [never] ? T : never
  : FieldValue;
type AllFields<Row, Json extends boolean> = {
  [Key in keyof Row]-?: Comparable<Required<Row>[Key], Json>;
};
type Field<Row, Json extends boolean> = {
  [Key in keyof Row]-?: Row[Key] extends Comparable<Row[Key], Json> ? Key : never;
}[keyof Row] &
  string;

type Saved<Row, Keys extends keyof Row> = {
  [Key in Keys]: Pick<Row, Key> & Partial<Pick<Row, Keys>>;
}[Keys];

export interface UpdateInput extends CheckOptions {
  compare?: 'json';
  read: () => Awaitable<object>;
  expect: { saved: object; unchanged?: readonly string[] | '*' };
}

interface Fields<Row extends object, Json extends boolean> extends UpdateInput {
  lookup?: never;
  readAll?: never;
  /** Read one record from the source of truth. */
  read: () => Awaitable<Row>;
  expect: NoInfer<{
    saved: Saved<Row, Field<Row, Json>>;
    created?: never;
    removed?: never;
    retained?: never;
    /** Protect named fields, or use '*' to check all other fields. */
    unchanged?: readonly Field<Row, Json>[] |
      (Required<Row> extends AllFields<Row, Json> ? '*' : never);
  }>;
}

export interface UpdateCheck<Row extends object> extends Fields<Row, false> {
  compare?: never;
}

export interface JsonUpdateCheck<Row extends object> extends Fields<Row, true> {
  /** Compare JSON fields by value. Array order matters, object key order doesn't. */
  compare: 'json';
}

/** Field names only. Snapshots may contain sensitive values. */
export interface UpdateReport {
  readonly name: string;
  readonly attempts: number;
  /** Present when a confirmation read was made. */
  readonly firstMatchAttempt?: number;
  readonly matched: readonly string[];
  readonly mismatched: readonly string[];
  readonly alreadyMatched: readonly string[];
  readonly changed: readonly string[];
}

function record(value: unknown, source: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${source} must be a record.`);
  }
}

function snapshot(row: unknown, fields: string[], source: string, json: boolean, all = false) {
  record(row, source);
  const values = new Map<string, FieldValue>();
  for (const key of fields) {
    const present = all
      ? Object.prototype.propertyIsEnumerable.call(row, key)
      : Object.hasOwn(row, key);
    if (!present) {
      throw new TypeError(`${source} is missing field ${JSON.stringify(key)}.`);
    }
  }
  for (const key of all ? Object.keys(row) : fields) {
    if (json) {
      const label = `${source} field ${JSON.stringify(key)}`;
      const property = Object.getOwnPropertyDescriptor(row, key);
      if (!property || !('value' in property)) throw new TypeError(`${label} must be a JSON value.`);
      values.set(key, jsonKey(property.value, label));
      continue;
    }
    const value = row[key];
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new TypeError(
        `${source} field ${JSON.stringify(key)} must be a string, finite number, boolean or null.`,
      );
    }
    values.set(key, value);
  }
  return values;
}

export async function verifyUpdate(check: UpdateInput): Promise<UpdateReport> {
  const config = options(check, 'Save changes');
  const { read, expect } = check;
  const { saved, unchanged } = expect;
  if (typeof read !== 'function') throw new TypeError('Provide a read function.');
  record(saved, 'expect.saved');
  const keys = Object.keys(saved);
  if (!keys.length) throw new TypeError('Provide at least one field in expect.saved.');
  const all = unchanged === '*';
  if (unchanged === undefined && Object.hasOwn(expect, 'unchanged')) {
    throw new TypeError("Provide fields or '*' for expect.unchanged, or omit it.");
  }
  if (unchanged !== undefined && !all && !Array.isArray(unchanged)) {
    throw new TypeError("expect.unchanged must be an array or '*'.");
  }
  const keep = all || unchanged === undefined ? [] : [...unchanged];
  const fields = [...keys, ...keep];
  if (
    new Set(fields).size !== fields.length ||
    fields.some((key) => typeof key !== 'string' || !key.trim())
  ) {
    throw new TypeError('Use distinct, non-blank field names across saved and unchanged.');
  }
  const json = check.compare === 'json';
  const wanted = snapshot(saved, keys, 'expect.saved', json);
  const before = snapshot(await read(), fields, 'read() before the action', json, all);
  const alreadyMatched = keys.filter((key) => before.get(key) === wanted.get(key));

  const protectedFields = [...before.keys()].filter((key) => !wanted.has(key));
  protectedFields.push(...alreadyMatched);
  function compare(after: Map<string, FieldValue>, attempts: number): UpdateReport {
    const changed = protectedFields.filter((key) => after.get(key) !== before.get(key));
    if (all) {
      for (const key of after.keys()) {
        if (!before.has(key)) changed.push(key);
      }
    }
    return {
      name: config.name,
      attempts,
      alreadyMatched,
      matched: keys.filter((key) => after.get(key) === wanted.get(key)),
      mismatched: keys.filter((key) => after.get(key) !== wanted.get(key)),
      changed,
    };
  }

  if (alreadyMatched.length === keys.length) throw new StateprintError(compare(before, 0));
  const matches = (report: UpdateReport) => !report.mismatched.length && !report.changed.length;
  const report = await run(
    config,
    async (attempts) => {
      const after = snapshot(await read(), fields, 'read() after the action', json, all);
      return compare(after, attempts);
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
