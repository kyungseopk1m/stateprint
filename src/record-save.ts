import { isDeepStrictEqual } from 'node:util';
import type { BrowserContext, Page, Request } from 'playwright';
import { wait } from './check.js';
import { withinLimit } from './record-timing.js';
import { loadStoredRecord } from './stored.js';
import type { FieldValue } from './update.js';

export interface SaveDriver {
  open?: (page: Page) => Promise<void>;
  edit: (page: Page) => Promise<void>;
  read: (request: BrowserContext['request'], url: string) => unknown;
  saveCheck: {
    id: string | number;
    effects: Record<string, Record<string, FieldValue>>;
    identify: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
  };
}

type Outcome = 'saved' | 'not-saved' | 'partial-save';
type Effect = {
  status: Outcome;
  httpStatus: number | null;
  fields: ('saved' | 'unchanged' | 'already-matched')[];
};

type Observation = {
  request: 'observed' | 'not-observed';
  httpStatus: number | null;
  fields: ('target' | 'initial' | 'already-matched' | 'other')[];
};

export type SaveReport =
  | { status: Outcome; effects: Effect[] }
  | { status: 'inconclusive'; reason: string; editStarted: boolean; evidence?: Observation[] };

class InvalidRead extends Error {}

function value(row: unknown, key: string): FieldValue {
  if (row && typeof row === 'object' && !Array.isArray(row)) {
    const raw = Object.getOwnPropertyDescriptor(row, key)?.value;
    if (raw === null || typeof raw === 'string' || typeof raw === 'boolean' || Number.isFinite(raw))
      return raw;
  }
  throw new InvalidRead('READ_FIELD_MISMATCH');
}

function outcome(saved: boolean, missed: boolean): Outcome {
  return !saved ? 'not-saved' : missed ? 'partial-save' : 'saved';
}

export async function inspectSave(
  context: BrowserContext,
  url: string,
  driver: SaveDriver,
  visit: () => Promise<Page>,
  delay: number,
): Promise<SaveReport> {
  let editStarted = false;
  function inconclusive(reason: string): SaveReport {
    return { status: 'inconclusive', reason, editStarted };
  }

  if (['beforeSave', 'verifyWrites', 'isRejected', 'backgroundForm', 'drupalNodeId'].some(key => key in driver))
    return inconclusive('INCOMPATIBLE_HOOKS');
  const { id, effects, identify } = driver.saveCheck;
  const entries = Object.entries(effects);
  const keys = entries.map(([, group]) => Object.keys(group));
  const fields = keys.flat();
  if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.trim())) ||
      typeof effects !== 'object' || Array.isArray(effects) ||
      entries.length < 2 || entries.some(([name, group], i) =>
        !name.trim() || Array.isArray(group) || !keys[i]!.length) ||
      fields.includes('id') || new Set(fields).size !== fields.length ||
      fields.some(field => !field.trim()) || typeof identify !== 'function' ||
      typeof driver.read !== 'function' || typeof driver.edit !== 'function')
    return inconclusive('INVALID_SAVE_CHECK');

  const wanted = entries.map(([, group], i) => keys[i]!.map(key => value(group, key)));
  async function read() {
    const row = await withinLimit(loadStoredRecord(() => driver.read(context.request, url))).catch(() => null);
    if (!row) throw new InvalidRead('READ_FAILED');
    if (value(row, 'id') !== id) throw new InvalidRead('READ_ID_MISMATCH');
    return keys.map(group => group.map(key => value(row, key)));
  }

  const page = await visit().catch(() => null);
  if (!page) return inconclusive('OPEN_FAILED');
  const origin = new URL(url).origin;
  const requests: Request[] = [];
  const pending = new Set<Request>();
  let lastActivity = performance.now();
  const watch = (request: Request) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method())) return;
    requests.push(request);
    pending.add(request);
    lastActivity = performance.now();
  };
  const settled = (request: Request) => {
    if (pending.delete(request)) lastActivity = performance.now();
  };
  context.on('request', watch);
  context.on('requestfinished', settled);
  context.on('requestfailed', settled);
  try {
    const before = await read();
    if (!isDeepStrictEqual(before, await read()) || requests.length) return inconclusive('UNSTABLE_START');
    if (before.some((group, i) => isDeepStrictEqual(group, wanted[i])))
      return inconclusive('ALREADY_MATCHED');
    if (new URL(page.url()).origin !== origin) return inconclusive('UNEXPECTED_ORIGIN');
    try {
      editStarted = true;
      await driver.edit(page);
    } catch {
      return inconclusive('EDIT_FAILED');
    }
    const receipts = new Map<string, number | null>();
    let count = 0;
    const start = performance.now();
    const deadline = start + Math.max(1500, delay);
    const limit = start + 8000 + 2 * delay;
    while (true) {
      await wait(delay);
      const now = performance.now();
      if (now > limit) return inconclusive('UNFINISHED_WRITE');
      if (pending.size || now - lastActivity < delay) continue;
      const batch = requests.slice(count);
      count = requests.length;
      for (const request of batch) {
        if (new URL(request.url()).origin !== origin ||
            request.redirectedFrom() || request.frame() !== page.mainFrame())
          return inconclusive('UNEXPECTED_WRITE');
        const match = await withinLimit(Promise.resolve(identify(request)).then(name => ({ name })));
        if (!match) return inconclusive('UNEXPECTED_WRITE');
        const { name } = match;
        if (name === null) continue;
        if (typeof name !== 'string' || !entries.some(([key]) => key === name) || receipts.has(name))
          return inconclusive('UNEXPECTED_WRITE');
        const response = await request.response();
        if (response?.fromServiceWorker() || (!response && !request.failure()))
          return inconclusive('UNFINISHED_WRITE');
        receipts.set(name, response?.status() ?? null);
      }
      if (requests.length === count && (receipts.size === entries.length || now >= deadline)) break;
    }
    if (!receipts.size) return inconclusive('NO_MATCHING_WRITE');
    const after = await read();
    await page.close();
    await wait(delay);
    if (!isDeepStrictEqual(after, await read()) || requests.length !== count)
      return inconclusive('UNSTABLE_RESULT');
    const evidence = entries.map(([name], i): Observation => ({
      request: receipts.has(name) ? 'observed' : 'not-observed',
      httpStatus: receipts.get(name) ?? null,
      fields: after[i]!.map((actual, j) => {
        const initial = before[i]![j];
        const target = wanted[i]![j];
        if (actual === initial) return initial === target ? 'already-matched' : 'initial';
        return actual === target ? 'target' : 'other';
      }),
    }));
    const results: Effect[] = [];
    if (receipts.size !== entries.length)
      return { status: 'inconclusive', reason: 'MISSING_WRITE', editStarted, evidence };
    for (const effect of evidence) {
      const fields: Effect['fields'] = [];
      for (const field of effect.fields) {
        if (field === 'other')
          return { status: 'inconclusive', reason: 'UNEXPECTED_CHANGE', editStarted, evidence };
        fields.push(field === 'target' ? 'saved' : field === 'initial' ? 'unchanged' : field);
      }
      results.push({
        status: outcome(fields.includes('saved'), fields.includes('unchanged')),
        httpStatus: effect.httpStatus,
        fields,
      });
    }
    const states = results.flatMap(result => result.fields);
    return { status: outcome(states.includes('saved'), states.includes('unchanged')), effects: results };
  } catch (error) {
    return inconclusive(error instanceof InvalidRead ? error.message : 'SAVE_CHECK_FAILED');
  } finally {
    context.off('request', watch);
    context.off('requestfinished', settled);
    context.off('requestfailed', settled);
    if (!page.isClosed()) await page.close().catch(() => {});
  }
}
