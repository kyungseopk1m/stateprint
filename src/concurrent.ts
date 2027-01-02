import { milliseconds, retryOptions, run, wait, type Awaitable, type RetryOptions } from './check.js';
import type { FieldValue } from './update.js';

export const editCases = Object.freeze([
  'serial:first',
  'serial:second',
  'stale:first',
  'stale:second',
] as const);

export type EditCase = (typeof editCases)[number];
type Key<Row> = {
  [K in keyof Row]-?: Row[K] extends FieldValue ? K : never;
}[keyof Row] &
  string;

interface Edit<Editor, Row, K extends keyof Row> {
  field: K;
  value: NoInfer<Row[K]>;
  /** When supplied, inspect both fields again after input, before save submits. */
  fill?: (editor: Editor, value: NoInfer<Row[K]>) => Awaitable<unknown>;
  /** Submit and await completion. Without fill, this must also enter the value. */
  save: (editor: Editor, value: NoInfer<Row[K]>) => Awaitable<unknown>;
}

interface EditorCheck<Editor, Row> extends RetryOptions {
  /** Each case needs a fresh record. The suffix selects the first writer. */
  scenario: EditCase;
  /** Final delay after the second save matches. A shorter positive confirmAfterMs adds an earlier read. */
  finalConfirmAfterMs?: number;
  /** Return a fresh editor after the record has loaded. Polling applies only to read(). */
  open: () => Awaitable<Editor>;
  /** Independently read the persisted fields. */
  read: () => Awaitable<Row>;
  close?: (editor: Editor) => Awaitable<unknown>;
}

export interface ConcurrentEditCheck<
  Editor extends object,
  Row extends object,
  A extends Key<Row>,
  B extends Key<Row>,
> extends EditorCheck<Editor, Row> {
  /** Read both fields from the loaded editor without refreshing it. */
  inspect: (editor: Editor) => Awaitable<Pick<NoInfer<Row>, A | B>>;
  first: Edit<Editor, Row, A>;
  second: Edit<Editor, Row, B>;
}

interface TextEdit<Editor, Row, K extends keyof Row> {
  field: K;
  value: NoInfer<Row[K]> & string;
  fill?: never;
  save?: never;
  input: (editor: Editor) => {
    inputValue(): Awaitable<string>;
    fill(value: string): Awaitable<unknown>;
  };
}

export interface ConcurrentTextEditCheck<
  Editor extends object,
  Row extends object,
  A extends Key<Row>,
  B extends Key<Row>,
> extends EditorCheck<Editor, Row> {
  first: TextEdit<Editor, Row, A>;
  second: TextEdit<Editor, Row, B>;
  save: (editor: Editor) => Awaitable<unknown>;
  inspect?: never;
}

export interface ConcurrentEditReport {
  readonly scenario: EditCase;
  readonly order: readonly [string, string];
  readonly attempts: readonly [number, number];
}

type Failure =
  | 'ALREADY_MATCHED'
  | 'EDITOR_MISMATCH'
  | 'FIRST_SAVE_MISMATCH'
  | 'SECOND_SAVE_MISMATCH'
  | 'UNSTABLE_RESULT'
  | 'OVERWRITTEN';

export class ConcurrentEditError extends Error {
  constructor(
    readonly code: Failure,
    readonly scenario: EditCase,
    readonly fields: readonly string[],
    readonly phase: 'baseline' | 'open' | 'recheck' | 'filled' | 'persisted' | 'confirmation',
    readonly confirmed = false,
  ) {
    super(`${scenario} ${code} (${phase}) ${JSON.stringify(fields)}`);
    this.name = 'ConcurrentEditError';
  }
}

function scalar(value: unknown, source: string): FieldValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  throw new TypeError(`${source} must be a string, finite number, boolean or null.`);
}

function keys(input: object, allowed: string[]) {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.getOwnPropertyNames(input).some((key) => !allowed.includes(key))
  )
    throw new TypeError(`Expected only these keys: ${allowed.join(', ')}.`);
}

function textFields<Editor, Row, A extends keyof Row, B extends keyof Row>(
  first: TextEdit<Editor, Row, A>,
  second: TextEdit<Editor, Row, B>,
  save: (editor: Editor) => Awaitable<unknown>,
) {
  if (typeof save !== 'function') throw new TypeError('Provide a shared save function.');
  function bind<K extends keyof Row>(edit: TextEdit<Editor, Row, K>) {
    keys(edit, ['field', 'value', 'input']);
    const { field, value, input } = edit;
    if (typeof input !== 'function' || typeof value !== 'string')
      throw new TypeError('Each text edit requires an input function and a string value.');
    const locate = (editor: Editor) => {
      const control = input(editor);
      if (typeof control?.fill !== 'function' || typeof control.inputValue !== 'function')
        throw new TypeError('Expected an input with fill() and inputValue().');
      return control;
    };
    return {
      change: {
        field,
        value,
        fill: (editor: Editor) => locate(editor).fill(value),
        save: (editor: Editor) => save(editor),
      },
      read: (editor: Editor) => locate(editor).inputValue(),
    };
  }
  const left = bind(first);
  const right = bind(second);
  return {
    first: left.change,
    second: right.change,
    inspect: async (editor: Editor) => ({
      [left.change.field]: await left.read(editor),
      [right.change.field]: await right.read(editor),
    }),
  };
}

type Pair = readonly [FieldValue, FieldValue];

export async function concurrentEdit<
  Editor extends object,
  Row extends Record<string, any>,
  A extends Key<Row>,
  B extends Key<Row>,
>(
  check: ConcurrentEditCheck<Editor, Row, A, B> | ConcurrentTextEditCheck<Editor, Row, A, B>,
): Promise<ConcurrentEditReport> {
  const text = check && typeof check === 'object' && 'save' in check;
  keys(check, [
    'scenario',
    'open',
    text ? 'save' : 'inspect',
    'read',
    'first',
    'second',
    'close',
    'timeoutMs',
    'intervalMs',
    'confirmAfterMs',
    'finalConfirmAfterMs',
  ]);
  const { scenario, open, read, close } = check;
  const bindings = text ? textFields(check.first, check.second, check.save) : check;
  const { inspect } = bindings;
  if (!editCases.includes(scenario))
    throw new TypeError('Choose a scenario from stateprint.editCases.');
  if (
    typeof open !== 'function' ||
    typeof inspect !== 'function' ||
    typeof read !== 'function' ||
    (close !== undefined && typeof close !== 'function')
  )
    throw new TypeError('Provide open and read functions, plus inspect or a shared save function.');
  const timing = retryOptions(check);
  const { finalConfirmAfterMs = timing.confirmAfterMs } = check;
  milliseconds('finalConfirmAfterMs', finalConfirmAfterMs, 0);
  function edit<K extends Key<Row>>(input: Edit<Editor, Row, K>) {
    if (input && Object.hasOwn(input, 'input'))
      throw new TypeError('Use input with a shared save function instead of inspect.');
    keys(input, ['field', 'value', 'fill', 'save']);
    const { field, value, fill, save } = input;
    if (fill !== undefined && typeof fill !== 'function')
      throw new TypeError('Expected fill to be a function.');
    if (typeof field !== 'string' || !field.trim() || typeof save !== 'function')
      throw new TypeError('Each edit requires a field, value and save function.');
    return {
      field,
      value: scalar(value, `Target for ${JSON.stringify(field)}`),
      fill: fill && ((editor: Editor) => fill(editor, value)),
      write: (editor: Editor) => save(editor, value),
    };
  }
  const first = edit(bindings.first);
  const second = edit(bindings.second);
  const [a, b] = scenario.endsWith(':first') ? [first, second] : [second, first];
  if (a.field === b.field) throw new TypeError('Choose two distinct edit fields.');
  const order = [a.field, b.field] as const;
  const stale = scenario.startsWith('stale:');

  function pair(row: object, source: string, requireText = false): Pair {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new TypeError(`${source} must return a record.`);
    function field(key: string) {
      const label = JSON.stringify(key);
      if (!Object.hasOwn(row, key)) throw new TypeError(`${source} is missing field ${label}.`);
      const value = (row as Record<string, unknown>)[key];
      if (requireText && typeof value !== 'string')
        throw new TypeError(`${source} field ${label} must be a string for text inputs.`);
      return scalar(value, `${source} field ${label}`);
    }
    return [field(a.field), field(b.field)];
  }
  const before = pair(await read(), 'read() before editing', text);
  const mid: Pair = [a.value, before[1]];
  const after: Pair = [a.value, b.value];
  const unchanged = order.filter((_, i) => before[i] === after[i]);
  if (unchanged.length)
    throw new ConcurrentEditError('ALREADY_MATCHED', scenario, unchanged, 'baseline');

  function differences(actual: Pair, expected: Pair) {
    return order.filter((_, i) => actual[i] !== expected[i]);
  }
  async function loaded(editor: Editor, expected: Pair, phase: 'open' | 'recheck' | 'filled') {
    const fields = differences(
      pair(await inspect(editor), `inspect() at ${phase}`, text),
      expected,
    );
    if (fields.length) throw new ConcurrentEditError('EDITOR_MISMATCH', scenario, fields, phase);
  }
  async function persist(editor: Editor, index: 0 | 1) {
    const change = index === 0 ? a : b;
    const expected = index === 0 ? mid : after;
    if (change.fill) {
      await change.fill(editor);
      const visible: Pair = stale && index === 1 ? [before[0], b.value] : expected;
      await loaded(editor, visible, 'filled');
    }
    const confirmAfterMs = index === 0 ? timing.confirmAfterMs : finalConfirmAfterMs;
    const result = await run(
      { ...timing, confirmAfterMs, action: async () => change.write(editor) },
      async (attempts, deadline) => {
        const actual = pair(await read(), `read() after save ${index + 1}`);
        return { attempts, deadline, actual, fields: differences(actual, expected) };
      },
      (result) => !result.fields.length,
      timing.confirmAfterMs,
    );
    if (result.fields.length) {
      const confirm = index === 1 && confirmAfterMs > 0;
      if (confirm) {
        const remaining = Math.ceil(result.deadline - performance.now());
        await wait(Math.max(confirmAfterMs, remaining));
        const next = pair(await read(), 'read() during confirmation');
        const changed = differences(next, result.actual);
        if (changed.length)
          throw new ConcurrentEditError('UNSTABLE_RESULT', scenario, changed, 'confirmation');
      }
      const reverted = result.actual[0] === before[0] && result.actual[1] === b.value;
      const code =
        index === 0 ? 'FIRST_SAVE_MISMATCH' : reverted ? 'OVERWRITTEN' : 'SECOND_SAVE_MISMATCH';
      throw new ConcurrentEditError(
        code,
        scenario,
        result.fields,
        'firstMatchAttempt' in result ? 'confirmation' : 'persisted',
        confirm,
      );
    }
    return result.attempts;
  }

  const editors: Editor[] = [];
  async function acquire(expected: Pair) {
    const editor = await open();
    if (!editor || typeof editor !== 'object' || editors.includes(editor))
      throw new TypeError('open() must return a distinct editor object each time.');
    editors.push(editor);
    await loaded(editor, expected, 'open');
    return editor;
  }

  let failed = false;
  try {
    const left = await acquire(before);
    const early = stale ? await acquire(before) : undefined;
    const initial = await persist(left, 0);
    const right = early ?? (await acquire(mid));
    if (early) await loaded(early, before, 'recheck');
    const final = await persist(right, 1);
    return { scenario, order, attempts: [initial, final] };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (close) {
      const errors: unknown[] = [];
      for (const editor of editors.reverse()) {
        try {
          await close(editor);
        } catch (error) {
          errors.push(error);
        }
      }
      if (!failed && errors.length) throw new AggregateError(errors, 'Failed to close editors.');
    }
  }
}
