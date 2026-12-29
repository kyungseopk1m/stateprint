import type { BrowserContext, Page, Request } from 'playwright';
import { loadStoredRecord } from './stored.js';
import { concurrentEdit, type EditCase } from './concurrent.js';

type Field = { css: string; before: string; after: string };
type Capture = { fields: Field[]; button: string };
type Recording = Capture & {
  url: string;
  method: string;
  path: string;
  keys: string[];
  requiresReader?: boolean;
};
type Reader = (request: BrowserContext['request'], url: string) => unknown;
type Opener = (page: Page) => Promise<void>;

export function localUrl(input: string) {
  const u = new URL(input);
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new Error('Use a loopback editor URL without credentials, query or fragment.');
  return u;
}

async function visit(context: BrowserContext, url: string, open?: Opener) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (new URL(page.url()).origin !== localUrl(url).origin) throw new Error('Unexpected origin.');
    await open?.(page);
    if (new URL(page.url()).origin !== localUrl(url).origin) throw new Error('Unexpected origin.');
    return page;
  } catch (e) {
    await page.close();
    throw e;
  }
}

// Install only after navigation and any setup or login steps.
function listen() {
  const originals = new WeakMap<Element, string>();
  const edits = new Map<Element, Field>();
  let blocked = false;
  function remember(event: Event) {
    const el = event.target;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (!originals.has(el)) originals.set(el, el.value);
    }
  }
  document.addEventListener('focusin', remember, true);
  document.addEventListener('beforeinput', remember, true);
  document.addEventListener(
    'input',
    (event) => {
      const el = event.target;
      if (
        !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ||
        !originals.has(el) ||
        !(
          el instanceof HTMLTextAreaElement ||
          ['text', 'email', 'number', 'url', 'tel'].includes(el.type)
        ) ||
        /password|passwd|passphrase|secret|token|credential|passcode|api[ _-]?key|authorization|cookie|one-time-code|cc-|(?:^|[^a-z0-9])(pin|pwd|otp|ssn)(?:$|[^a-z0-9])/i.test(
          [
            el.name,
            el.id,
            el.placeholder,
            el.autocomplete,
            el.getAttribute('aria-label'),
            ...Array.from(el.labels ?? [], (l) => l.textContent),
          ].join(' '),
        )
      ) {
        blocked = true;
        return;
      }
      const css = ['name', 'data-testid', 'placeholder', 'aria-label', 'id']
        .flatMap((attr) => {
          const v = el.getAttribute(attr);
          return v ? [el.localName + '[' + attr + '="' + CSS.escape(v) + '"]'] : [];
        })
        .find((sel) => document.querySelectorAll(sel).length === 1);
      if (!css) {
        blocked = true;
        return;
      }
      const before = originals.get(el)!;
      if (el.value === before) edits.delete(el);
      else edits.set(el, { css, before, after: el.value });
    },
    true,
  );
  document.addEventListener(
    'click',
    (event) => {
      if (!(event.target instanceof Element)) return;
      const btn = event.target.closest('button,input[type=submit],[role=button]');
      if (!btn) return;
      const button = (
        btn instanceof HTMLInputElement
          ? btn.value
          : btn.getAttribute('aria-label') || btn.textContent || ''
      )
        .trim()
        .replace(/\s+/g, ' ');
      const valid =
        !blocked &&
        edits.size === 2 &&
        Array.from(edits).every(
          ([el, f]) =>
            document.querySelector(f.css) === el && (el as HTMLInputElement).value === f.after,
        );
      const send = (window as unknown as { spRecord: (capture: Capture) => void }).spRecord;
      send({ button, fields: valid ? [...edits.values()] : [] });
    },
    true,
  );
}
function payload(req: Request) {
  const mime = req.headers()['content-type']?.split(';')[0]?.trim();
  const data = req.postData();
  if (!data || data.length > 262144) return [];
  if (mime === 'application/x-www-form-urlencoded') return [...new URLSearchParams(data)];
  if (mime !== 'application/json') return [];
  const body = JSON.parse(data);
  return body && typeof body === 'object' && !Array.isArray(body) ? Object.entries(body) : [];
}
function matches(
  page: Page,
  request: Request,
  origin: string,
  values: string[],
  expected?: string[],
) {
  try {
    if (
      !['POST', 'PUT', 'PATCH'].includes(request.method()) ||
      request.redirectedFrom() ||
      request.frame() !== page.mainFrame() ||
      new URL(request.url()).origin !== origin
    )
      return false;
    const entries = payload(request);
    const keys = values.map((value, i) =>
      entries.filter(([k, v]) => v === value && (!expected || expected[i] === k)),
    );
    return (
      keys.every(
        (k) => k.length === 1 && entries.filter(([key]) => key === k[0]![0]).length === 1,
      ) && new Set(keys.map((k) => k[0]![0])).size === values.length
    );
  } catch {
    return false;
  }
}
function isWrite(request: Request, origin: string) {
  return (
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) &&
    new URL(request.url()).origin === origin
  );
}

async function input(page: Page, field: Field) {
  const control = page.locator(field.css);
  // Some editors render empty controls before loading their model.
  const end = Date.now() + 2000;
  let value = await control.inputValue();
  while (value === '' && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 75));
    value = await control.inputValue();
  }
  return value;
}

export class WriteConflict extends Error {
  constructor(
    readonly status: 409 | 412,
    readonly phase: 'demonstration' | 'reset' | 'first-save' | 'second-save',
  ) {
    super(`Write rejected due to a conflict during ${phase} (HTTP ${status}).`);
    this.name = 'WriteConflict';
  }
}

export class RecordingError extends Error {}

async function withinLimit<T>(operation: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 8000);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function snapshot(context: BrowserContext, url: string, reader: Reader) {
  localUrl(url);
  const row = await withinLimit(loadStoredRecord(() => reader(context.request, url))).catch(
    () => null,
  );
  if (row === null) throw new RecordingError('READ_FAILED');
  const fields = new Map<string, string>();
  if (row && typeof row === 'object' && !Array.isArray(row)) {
    for (const key of Object.getOwnPropertyNames(row)) {
      const value: unknown = Object.getOwnPropertyDescriptor(row, key)?.value;
      if (typeof value === 'string') fields.set(key, value);
      if (typeof value === 'number' && Number.isFinite(value)) fields.set(key, String(value));
    }
  }
  if (fields.size < 2) throw new RecordingError('READ_FIELD_MISMATCH');
  return (keys: string[]) =>
    keys.map((key) => {
      const value = fields.get(key);
      if (value === undefined) throw new RecordingError('READ_FIELD_MISMATCH');
      return value;
    });
}

function verify(values: string[], visible: string[]) {
  if (values.some((value, i) => value !== visible[i]))
    throw new RecordingError('Editor and stored values disagree.');
}

async function accepted(request: Request): Promise<boolean | 409 | 412> {
  const response = await withinLimit(request.response());
  if (!response || response.fromServiceWorker()) return false;
  const status = response.status();
  if (status === 409 || status === 412) return status;
  if (response.ok()) return true;
  const location = response.headers().location;
  return (
    [302, 303].includes(response.status()) &&
    !!location &&
    new URL(location, request.url()).origin === new URL(request.url()).origin
  );
}
export async function capture(
  context: BrowserContext,
  url: string,
  edit: (page: Page) => Promise<void>,
  open?: Opener,
  reader?: Reader,
): Promise<{ recording: Recording; target: string }> {
  const page = await visit(context, url, open);
  const clicks: Capture[] = [];
  const writes: Request[] = [];
  const early = new Set<Request>();
  try {
    await page.exposeBinding('spRecord', ({ frame }, value: Capture) => {
      if (frame === page.mainFrame()) clicks.push(value);
    });
    await page.evaluate(listen);
    page.on('request', (r) => {
      if (isWrite(r, new URL(url).origin)) {
        if (!clicks.length) early.add(r);
        writes.push(r);
      }
    });
    const before = reader && (await snapshot(context, url, reader));
    await edit(page);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const click = clicks[0];
    if (
      clicks.length !== 1 ||
      !click ||
      click.fields.length !== 2 ||
      !/^(save|update|apply|submit)\b/i.test(click.button)
    )
      throw new RecordingError('Expected two identifiable text fields and one Save click.');
    const values = click.fields.map((f) => f.after);
    if (
      values.some((v) => !v) ||
      click.fields.some((f) => !f.before || f.before === f.after) ||
      new Set(values).size !== 2 ||
      new Set(click.fields.map((f) => f.css)).size !== 2
    )
      throw new RecordingError('Use two distinct values and controls.');
    const req = writes[0];
    const result =
      req && !early.has(req) && matches(page, req, new URL(url).origin, values)
        ? await accepted(req)
        : false;
    if (typeof result === 'number') await new Promise((resolve) => setTimeout(resolve, 350));
    if (!req || writes.length !== 1 || !result)
      throw new RecordingError('No unique successful write for these fields.');
    if (typeof result === 'number') throw new WriteConflict(result, 'demonstration');
    const keys = values.map((value) => payload(req).find(([, v]) => v === value)![0]);
    if (before)
      verify(
        before(keys),
        click.fields.map((field) => field.before),
      );
    const fresh = await visit(context, url, open);
    try {
      for (const f of click.fields)
        if ((await input(fresh, f)) !== f.after)
          throw new RecordingError('Recorded changes did not persist.');
    } finally {
      await fresh.close();
    }
    if (reader) {
      const after = await snapshot(context, url, reader);
      verify(after(keys), values);
    }
    if (writes.length !== 1) throw new RecordingError('Multiple writes observed.');
    // The full write URL may carry a token, so keep it out of the saved recording.
    return {
      target: req.url(),
      recording: {
        fields: click.fields.map(({ css, before, after }) => ({ css, before, after })),
        button: click.button,
        keys,
        ...(reader && { requiresReader: true }),
        url,
        method: req.method(),
        path: new URL(req.url()).pathname,
      },
    };
  } finally {
    await page.close();
  }
}

/** Read which of the recorded values each field holds. Never saves. */
export async function leftover(
  context: BrowserContext,
  r: Recording,
  open?: Opener,
  reader?: Reader,
) {
  if (r.requiresReader && !reader) throw new RecordingError('A read helper is required.');
  const page = !reader || open ? await visit(context, r.url, open) : undefined;
  const values: string[] = [];
  try {
    if (reader) {
      const pick = await snapshot(context, r.url, reader);
      values.push(...pick(r.keys));
    } else if (page) {
      for (const f of r.fields) values.push(await input(page, f));
    }
  } finally {
    await page?.close();
  }
  return r.fields.map((f, i) =>
    values[i] === f.before ? 'original' : values[i] === f.after ? 'demonstrated' : 'changed',
  );
}

export async function replay(
  context: BrowserContext,
  r: Recording,
  scenario: EditCase,
  open?: Opener,
  reader?: Reader,
) {
  if (r.requiresReader && !reader) throw new RecordingError('A read helper is required.');
  const origin = localUrl(r.url).origin;
  const [a, b] = r.fields;
  if (!a || !b || r.keys?.length !== 2) throw new RecordingError('Expected two fields.');
  const writes = new WeakMap<Page, Request[]>();
  const load = async () => {
    const page = await visit(context, r.url, open);
    const seen: Request[] = [];
    page.on('request', (request) => {
      if (isWrite(request, origin)) seen.push(request);
    });
    writes.set(page, seen);
    return page;
  };
  const inspect = async (p: Page) => ({
    a: await input(p, a),
    b: await input(p, b),
  });
  async function checked(p: Page) {
    const state = await inspect(p);
    if (reader) {
      const stored = await snapshot(context, r.url, reader);
      verify(stored(r.keys), [state.a, state.b]);
    }
    return state;
  }
  async function read() {
    const p = await load();
    try {
      return await checked(p);
    } finally {
      await p.close();
    }
  }
  async function save(
    p: Page,
    changes: [Field, string][],
    phase: 'reset' | 'first-save' | 'second-save',
  ) {
    const values = changes.map(([, v]) => v);
    const keys = changes.map(([f]) => r.keys[r.fields.indexOf(f)]!);
    if (new URL(p.url()).origin !== origin) throw new RecordingError('Unexpected origin.');
    const seen = writes.get(p)!;
    if (seen.length) throw new RecordingError('Unexpected write before submission.');
    const [write] = await Promise.all([
      p.waitForRequest((q) => isWrite(q, origin)),
      p.getByRole('button', { name: r.button, exact: true }).click(),
    ]);
    if (
      write.method() !== r.method ||
      new URL(write.url()).pathname !== r.path ||
      !matches(p, write, origin, values, keys)
    )
      throw new RecordingError('Write failed.');
    const result = await accepted(write);
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (seen.length !== 1) throw new RecordingError('Multiple writes observed.');
    if (typeof result === 'number') throw new WriteConflict(result, phase);
    if (!result) throw new RecordingError('Write failed.');
  }
  // Reuse only a disposable record in one of the four known states.
  const p = await load();
  try {
    const state = await checked(p);
    if (![a.before, a.after].includes(state.a) || ![b.before, b.after].includes(state.b))
      throw new RecordingError('Unexpected starting values.');
    const changed: [Field, string][] = [];
    for (const [key, f] of [
      ['a', a],
      ['b', b],
    ] as const) {
      if (state[key] !== f.after) {
        await p.locator(f.css).fill(f.after);
        changed.push([f, f.after]);
      }
    }
    if (changed.length) await save(p, changed, 'reset');
  } finally {
    await p.close();
  }
  const baseline = await read();
  if (baseline.a !== a.after || baseline.b !== b.after) throw new RecordingError('Reset failed.');
  const change = (field: 'a' | 'b', f: Field) => ({
    field,
    value: f.before,
    fill: (page: Page) => page.locator(f.css).fill(f.before),
    save: (page: Page) => {
      const first = scenario.endsWith(':first') ? a : b;
      return save(page, [[f, f.before]], f === first ? 'first-save' : 'second-save');
    },
  });
  return concurrentEdit({
    scenario,
    confirmAfterMs: 250,
    open: load,
    inspect,
    read,
    first: change('a', a),
    second: change('b', b),
    close: (page) => page.close(),
  });
}
