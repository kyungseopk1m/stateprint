import { options, run, type Awaitable, type CheckOptions } from './check.js';
import { StateprintError } from './error.js';

export type FieldValue = string | number | boolean | null;
type Field<Row> = {
  [Key in keyof Row]-?: Row[Key] extends FieldValue ? Key : never;
}[keyof Row] &
  string;

type Saved<Row> = {
  [Key in Field<Row>]: Pick<Row, Key> & Partial<Pick<Row, Field<Row>>>;
}[Field<Row>];

export interface UpdateInput extends CheckOptions {
  read: () => Awaitable<object>;
  expect: { saved: object; unchanged?: readonly string[] | '*' };
}

export interface UpdateCheck<Row extends object> extends UpdateInput {
  lookup?: never;
  readAll?: never;
  /** Read one record from the source of truth. */
  read: () => Awaitable<Row>;
  expect: NoInfer<{
    saved: Saved<Row>;
    created?: never;
    removed?: never;
    retained?: never;
    /** Protect named fields, or use '*' to check all other fields of a flat record. */
    unchanged?: readonly Field<Row>[] | (Required<Row>[keyof Row] extends FieldValue ? '*' : never);
  }>;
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

function snapshot(row: unknown, fields: string[], source: string, all = false) {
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
  const {
    read,
    expect: { saved, unchanged = [] },
  } = check;
  if (typeof read !== 'function') throw new TypeError('Provide a read function.');
  record(saved, 'expect.saved');
  const keys = Object.keys(saved);
  if (!keys.length) throw new TypeError('Provide at least one field in expect.saved.');
  const all = unchanged === '*';
  if (!all && !Array.isArray(unchanged)) {
    throw new TypeError("expect.unchanged must be an array or '*'.");
  }
  const keep = all ? [] : [...unchanged];
  const fields = [...keys, ...keep];
  if (
    new Set(fields).size !== fields.length ||
    fields.some((key) => typeof key !== 'string' || !key.trim())
  ) {
    throw new TypeError('Use distinct, non-blank field names across saved and unchanged.');
  }
  const wanted = snapshot(saved, keys, 'expect.saved');
  const before = snapshot(await read(), fields, 'read() before the action', all);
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
      const after = snapshot(await read(), fields, 'read() after the action', all);
      return compare(after, attempts);
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
