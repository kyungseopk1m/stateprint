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
  expect: { saved: object; unchanged?: readonly string[] };
}

export interface UpdateCheck<Row extends object> extends UpdateInput {
  /** Read one record from the source of truth. */
  read: () => Awaitable<Row>;
  expect: NoInfer<{
    saved: Saved<Row>;
    /** Compare these fields to their values just before the action. */
    unchanged?: readonly Field<Row>[];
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

function snapshot(row: unknown, fields: string[], source: string) {
  record(row, source);
  const values = new Map<string, FieldValue>();
  for (const key of fields) {
    if (!Object.hasOwn(row, key)) {
      throw new TypeError(`${source} is missing field ${JSON.stringify(key)}.`);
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
  const {
    read,
    expect: { saved, unchanged = [] },
  } = check;
  if (typeof read !== 'function') throw new TypeError('Provide a read function.');
  record(saved, 'expect.saved');
  const keys = Object.keys(saved);
  if (!keys.length) throw new TypeError('Provide at least one field in expect.saved.');
  if (!Array.isArray(unchanged)) throw new TypeError('expect.unchanged must be an array.');
  const keep = [...unchanged];
  const fields = [...keys, ...keep];
  if (
    new Set(fields).size !== fields.length ||
    fields.some((key) => typeof key !== 'string' || !key.trim())
  ) {
    throw new TypeError('Use distinct, non-blank field names across saved and unchanged.');
  }
  const wanted = snapshot(saved, keys, 'expect.saved');
  const before = snapshot(await read(), fields, 'read() before the action');
  const alreadyMatched = keys.filter((key) => before.get(key) === wanted.get(key));

  const protectedFields = [...keep, ...alreadyMatched];
  function compare(after: Map<string, FieldValue>, attempts: number): UpdateReport {
    return {
      name: config.name,
      attempts,
      alreadyMatched,
      matched: keys.filter((key) => after.get(key) === wanted.get(key)),
      mismatched: keys.filter((key) => after.get(key) !== wanted.get(key)),
      changed: protectedFields.filter((key) => after.get(key) !== before.get(key)),
    };
  }

  if (alreadyMatched.length === keys.length) throw new StateprintError(compare(before, 0));
  const matches = (report: UpdateReport) => !report.mismatched.length && !report.changed.length;
  const report = await run(
    config,
    async (attempts) => {
      const after = snapshot(await read(), fields, 'read() after the action');
      return compare(after, attempts);
    },
    matches,
  );
  if (!matches(report)) throw new StateprintError(report);
  return report;
}
