import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { BrowserContext, Page, Request, Response } from 'playwright';
import {
  multipartFields,
  validBatch,
  verifyBatch,
  writeFingerprint,
  type VerifyWrites,
  type WriteBatch,
} from './record-batch.js';
import { backgroundRule, observeBackground, type BackgroundForm } from './record-background.js';
import { inspectSave, type SaveDriver, type SaveReport } from './record-save.js';
import { wait } from './check.js';
import { SaveMismatch, SaveRejected, type ObservedPair } from './record-mismatch.js';
import { loadStoredRecord } from './stored.js';
import { editCases, concurrentEdit, ConcurrentEditError, type EditCase } from './concurrent.js';
import { settleDelay, withinLimit, writeWindowMs } from './record-timing.js';

export type { SaveDriver, SaveReport } from './record-save.js';
export { SaveRejected };
export { wordpressPostLock } from './record-background.js';
export { matchesWritePlan, reviewWrites } from './record-draft.js';

type Field = { css: string; before: string; after: string };
type Candidate = Field & { alternate?: { css: string; type: string } };
type SaveButton = { button: string; buttonCss?: string; buttonScope?: 'fieldset' | 'form'; span?: true };
type Click = SaveButton & {
  repeat?: boolean;
  delegated?: boolean;
  task?: string;
  submitUrl?: string | undefined;
  fields: Candidate[];
  repeated: boolean;
};
type Recording = SaveButton & {
  fields: Field[];
  url: string;
  method: string;
  path: string;
  formPost?: true | 'xhr';
  formIdentity?: string;
  drupalNodeId?: number;
  formQuery?: string;
  task?: string;
  batch?: WriteBatch;
  background?: string;
  beforeSave?: true;
  settleMs?: number;
  keys: string[];
  requiresReader?: boolean;
  matchedBy?: 'response' | 'form';
};
type Reader = (request: BrowserContext['request'], url: string) => unknown;
type Opener = (page: Page) => Promise<void>;
type SaveHooks = {
  drupalNodeId?: number;
  verifyWrites?: VerifyWrites;
  beforeSave?: Opener;
  backgroundForm?: BackgroundForm;
  onBackgroundWrite?: () => void;
};
type RecordedState = 'original' | 'demonstrated';
export type RecordedPair = readonly [RecordedState, RecordedState];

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

async function visit(context: BrowserContext, url: string, open?: Opener, observe?: (page: Page) => void) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  try {
    if (typeof page.locator('button').and !== 'function')
      throw new UnsupportedPlaywright('Recording requires Playwright 1.34 or later (locator.and).');
    observe?.(page);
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

async function openForInspection(
  context: BrowserContext,
  url: string,
  open?: Opener,
  observe?: (page: Page) => void,
) {
  try {
    return await visit(context, url, open, observe);
  } catch (error) {
    if (error instanceof UnsupportedPlaywright) throw error;
    throw new RecordingError('Could not open the editor for observation.');
  }
}

const idNames = [/(?:^|[.\[_-])(?:id|uuid|pk|userid)$/i, /[a-z](?:Id|ID|Uuid|UUID)$/];

export async function inspectForm(
  context: BrowserContext,
  url: string,
  selector: string,
  { open }: { open?: Opener } = {},
) {
  const target = localUrl(url);
  if (typeof selector !== 'string' || !selector.trim())
    throw new RecordingError('Provide a CSS selector for one form.');
  async function sample() {
    const page = await openForInspection(context, target.href, open);
    try {
      await waitForFormDocument(page);
      const ids = await page.evaluate(({ selector, idNames, origin }) => {
        if (location.origin !== origin || document.readyState === 'loading') return;
        const forms = document.querySelectorAll(selector);
        const form = forms[0];
        if (forms.length !== 1 || !(form instanceof HTMLFormElement)) return;
        const pairs: [string, string][] = [];
        for (const input of document.querySelectorAll('input[type=hidden][name]')) {
          if (!(input instanceof HTMLInputElement) || input.form !== form || input.matches(':disabled')) continue;
          const key = input.name.replace(/[\[\]]+$/, '');
          if (idNames.some(pattern => pattern.test(key))) pairs.push([input.name, input.value]);
        }
        return pairs;
      }, { selector, idNames, origin: target.origin }).catch(() => undefined);
      if (!ids) throw new RecordingError('Expected one form in the main document on each visit.');
      return ids;
    } finally {
      await page.close();
    }
  }
  const first = await sample();
  const second = await sample();
  const hiddenIds = !isDeepStrictEqual(first, second) ? 'changed' : first.length ? 'unchanged' : 'none';
  return { hiddenIds, counts: [first.length, second.length] } as const;
}

export async function inspectBackground(
  context: BrowserContext,
  url: string,
  duration: number,
  { open, backgroundForm }: { open?: Opener; backgroundForm?: BackgroundForm } = {},
) {
  if (!Number.isInteger(duration) || duration < 1 || duration > 60000)
    throw new RangeError('Observe for 1 to 60000 milliseconds.');
  const target = localUrl(url);
  const rule = backgroundRule(backgroundForm, target.origin);
  const page = await openForInspection(context, target.href, open);
  try {
    const report = await observeBackground(page, duration, rule);
    if (!report) throw new RecordingError('The editor changed during observation.');
    return report;
  } finally {
    await page.close().catch(() => {});
  }
}

export async function checkSave(
  context: BrowserContext,
  url: string,
  driver: SaveDriver,
  settleMs?: number,
): Promise<SaveReport> {
  const target = localUrl(url).href;
  const delay = settleDelay(settleMs);
  try {
    return await inspectSave(context, target, driver, () => visit(context, target, driver.open), delay);
  } catch {
    return { status: 'inconclusive', reason: 'INVALID_SAVE_CHECK', editStarted: false };
  }
}

function buttonInspector() {
  const buttons = 'button,input[type=submit],input[type=button],input[type=image],[role=button]';
  function saveSpan(el: Element) {
    return el instanceof HTMLSpanElement &&
      /(?:^|[-_])(save|apply|update|submit)(?:$|[-_])/i.test(el.id) &&
      /^[a-z][a-z_-]*$/i.test(el.id) &&
      /^(?:[\ue000-\uf8ff] )?(save|update|apply|submit)\b/i.test(label(el)) &&
      !el.closest('[aria-disabled="true"]') &&
      !el.closest('form,a,button,label,[role],[contenteditable],[inert],[hidden]') &&
      !el.querySelector('button,a,input,textarea,select,[role],[contenteditable]') &&
      el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
  }
  function buttonText(el: Element) {
    if (el instanceof HTMLInputElement) return el.value;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest('[hidden],[aria-hidden="true"]')) text += node.textContent;
    }
    return text;
  }
  function label(el: Element) {
    const references = el.getAttribute('aria-labelledby')?.trim().split(/\s+/);
    const linked = references?.map((id) => document.getElementById(id)?.textContent).join(' ');
    const name =
      linked?.trim() ||
      el.getAttribute('aria-label') ||
      (el instanceof HTMLInputElement && el.type === 'image' && el.alt) ||
      buttonText(el).trim() ||
      el.querySelector('img')?.alt ||
      el.getAttribute('title') ||
      '';
    const text = name.trim().replace(/\s+/g, ' ');
    const icon = el.firstElementChild;
    if (
      icon?.matches('i:empty:not([aria-hidden="true"])') &&
      icon.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }) &&
      !el.matches('[aria-label],[aria-labelledby]')
    ) {
      const glyph = /^"([\ue000-\uf8ff])"$/.exec(getComputedStyle(icon, '::before').content);
      if (glyph) return glyph[1] + ' ' + text;
    }
    return text;
  }
  function grouped(btn: Element, selectors: string[], scope: 'fieldset' | 'form') {
    if (
      !(btn instanceof HTMLButtonElement || btn instanceof HTMLInputElement) ||
      btn.type !== 'submit' ||
      !btn.form
    )
      return false;
    if (
      btn.matches('[name],[form],[formaction],[formmethod],[formenctype],[formtarget],[formnovalidate]')
    )
      return false;
    const group = btn.closest(scope);
    if (!group || group.querySelectorAll(buttons).length !== 1) return false;
    return (
      selectors.length === 2 &&
      selectors.every((css) => {
        const matches = document.querySelectorAll(css);
        const field = matches[0];
        return (
          matches.length === 1 &&
          (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
          field.form === btn.form &&
          field.closest(scope) === group
        );
      })
    );
  }
  function toolbar(el: Element, selectors: string[]) {
    if (!(el instanceof HTMLButtonElement) || el.type !== 'button' || el.form) return;
    const task = el.parentElement?.getAttribute('task');
    if (!task || !/^[a-z][a-z0-9_-]*\.(apply|save)$/i.test(task) || selectors.length !== 2) return;
    const fields = selectors.map((css) => document.querySelectorAll(css));
    const first = fields[0]?.[0];
    const form = (first instanceof HTMLInputElement || first instanceof HTMLTextAreaElement) && first.form;
    if (!form || !fields.every((matches) => {
      const field = matches[0];
      return matches.length === 1 &&
        (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.form === form;
    })) return;
    const actions = form.querySelectorAll('input[type="hidden"][name="task"]');
    const input = actions[0];
    if (actions.length === 1 && input instanceof HTMLInputElement && input.form === form)
      return { task, form, input };
  }
  function proxy(el: Element | null, control: ReturnType<typeof toolbar>) {
    return !!control && el instanceof HTMLInputElement && el.type === 'submit' &&
      !el.matches('[name],[form],[formaction],[formmethod],[formenctype],[formtarget],[formnovalidate]') &&
      !el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }) && el.form === control.form &&
      control.input.value === control.task;
  }
  function destination(el: Element) {
    const submitter = (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) &&
      ['submit', 'image'].includes(el.type) ? el : undefined;
    const owner = el instanceof HTMLFormElement ? el : submitter?.form;
    if (!owner) return;
    const form = HTMLFormElement.prototype;
    const method = submitter?.hasAttribute('formmethod')
      ? submitter.formMethod
      : Reflect.get(form, 'method', owner);
    const action = submitter?.hasAttribute('formaction')
      ? submitter.formAction
      : Reflect.get(form, 'action', owner);
    let url: URL;
    try {
      url = new URL(action);
    } catch {
      return;
    }
    if (method === 'post' && url.origin === location.origin && !url.username && !url.password)
      return url;
  }
  return { buttons, label, grouped, destination, toolbar, proxy, saveSpan };
}

function listen({ buttons, label, grouped, destination, toolbar, proxy, saveSpan }: ReturnType<typeof buttonInspector>) {
  const originals = new WeakMap<Element, string>();
  const edits = new Map<Element, Candidate>();
  let blocked = false;
  function isSensitive(el: HTMLInputElement | HTMLTextAreaElement) {
    const labels = [
      el.name,
      el.id,
      el.placeholder,
      el.autocomplete,
      el.getAttribute('aria-label'),
      ...Array.from(el.labels ?? [], (l) => l.textContent),
    ].join(' ');
    const metadata = [labels, el.getAttribute('data-name'), el.getAttribute('data-testid')].join(
      ' ',
    );
    return /cc-/i.test(labels) || sensitiveMarker(metadata);
  }
  function sensitiveMarker(metadata: string) {
    const words = metadata
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    return (
      /password|passwd|passphrase|secret|token|credential|passcode|api[ _-]?key|authorization|cookie|one-time-code/i.test(
        metadata,
      ) ||
      /(?:^|[^a-z0-9])(?:cc|pin|pwd|otp|ssn|cvv|cvc)(?:$|[^a-z0-9])/i.test(metadata + ' ' + words)
    );
  }
  function uniqueSelector(el: Element, attr: string) {
    const value = el.getAttribute(attr);
    if (!value) return;
    const selector = el.localName + '[' + attr + '="' + CSS.escape(value) + '"]';
    return document.querySelectorAll(selector).length === 1 ? selector : undefined;
  }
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
        isSensitive(el)
      ) {
        blocked = true;
        return;
      }
      const unique = (attr: string) => uniqueSelector(el, attr);
      const primary =
        unique('name') ?? unique('data-testid') ?? unique('placeholder') ?? unique('aria-label');
      const id = primary ? undefined : unique('id');
      const named = primary ? undefined : unique('data-name');
      const css = primary ?? id ?? named;
      if (!css) {
        blocked = true;
        return;
      }
      const before = originals.get(el)!;
      if (el.value === before) edits.delete(el);
      else
        edits.set(el, {
          css,
          before,
          after: el.value,
          ...(id && named && { alternate: { css: named, type: el.type } }),
        });
    },
    true,
  );
  function buttonSelector(btn: Element) {
    for (const attr of ['data-testid', 'id']) {
      const value = btn.getAttribute(attr);
      if (!value || sensitiveMarker(value)) continue;
      if (attr === 'id' && !/^[a-z][a-z_-]*$/i.test(value)) continue;
      const css = uniqueSelector(btn, attr);
      if (css) return css;
    }
  }
  function buttonDetails(btn: Element): Omit<Click, 'fields'> {
    const button = label(btn);
    const buttonCss = buttonSelector(btn);
    if (buttonCss) return { button, buttonCss, repeated: false };
    const selectors = [...edits.values()].map((f) => f.css);
    if (grouped(btn, selectors, 'fieldset'))
      return { button, buttonScope: 'fieldset', repeated: false };
    const repeated = Array.from(document.querySelectorAll(buttons)).some(
      (el) =>
        el !== btn &&
        (!el.hasAttribute('role') || el.getAttribute('role') === 'button') &&
        (label(el) === button ||
          (el instanceof HTMLElement &&
            !el.matches('[aria-label],[aria-labelledby]') &&
            el.innerText.trim().replace(/\s+/g, ' ') === button)) &&
        !el.closest('[aria-hidden="true"]') &&
        el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true }),
    );
    if (repeated && grouped(btn, selectors, 'form') && destination(btn))
      return { button, buttonScope: 'form', repeated: false };
    return { button, repeated };
  }
  let originalButton: Element | undefined;
  let active: { event: Event; control: NonNullable<ReturnType<typeof toolbar>> } | undefined;
  document.addEventListener(
    'click',
    (event) => {
      if (!(event.target instanceof Element)) return;
      const native = event.target.closest(buttons);
      const btn = native ?? event.target.closest('span[id]');
      if (!btn) return;
      if (!native && (!event.isTrusted || !saveSpan(btn) || sensitiveMarker(btn.id) ||
          !uniqueSelector(btn, 'id'))) return;
      const identifies = (selector: string, element: Element) => {
        const matches = document.querySelectorAll(selector);
        return matches.length === 1 && matches[0] === element;
      };
      const valid =
        !blocked &&
        edits.size === 2 &&
        Array.from(edits).every(
          ([el, f]) =>
            identifies(f.css, el) &&
            (!f.alternate || identifies(f.alternate.css, el)) &&
            (el as HTMLInputElement).value === f.after,
        );
      const send = (window as unknown as { spRecord: (value: Click | 'submitted' | 'intercepted') => void }).spRecord;
      window.addEventListener('submit', (event) => {
        if (event.submitter === btn && destination(btn))
          send(event.defaultPrevented ? 'intercepted' : 'submitted');
      }, { once: true });
      if (event.isTrusted) originalButton ??= btn;
      const control = event.isTrusted && valid ? toolbar(btn, [...edits.values()].map(f => f.css)) : undefined;
      if (control) active = { event, control };
      send({
        ...(control && { task: control.task }),
        ...(!event.isTrusted && active?.event.eventPhase && proxy(btn, active.control) && { delegated: true }),
        ...(!event.isTrusted && btn === originalButton && { repeat: true }),
        ...buttonDetails(btn),
        ...(!native && { span: true, buttonCss: uniqueSelector(btn, 'id')! }),
        submitUrl: destination(control?.form ?? btn)?.href,
        fields: valid ? [...edits.values()] : [],
      });
    },
    true,
  );
}

const bodyLimit = 262144;

function jsonFields(data: string): [string, unknown][] {
  const body = JSON.parse(data);
  return body && typeof body === 'object' && !Array.isArray(body) ? Object.entries(body) : [];
}

async function formFields(type: string, data: string) {
  const entries: [string, string][] = [];
  const form = type.toLowerCase().startsWith('multipart/')
    ? await new Response(data, { headers: { 'content-type': type } }).formData()
    : new URLSearchParams(data);
  for (const [key, value] of form) {
    if (typeof value === 'string') entries.push([key, value.replaceAll('\r\n', '\n')]);
    else if (value.name || value.size) return [];
  }
  return entries;
}

function queryDigest(url: URL) {
  if (url.search) return createHash('sha256').update(url.search).digest('hex');
}

async function waitForFormDocument(page: Page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {
    throw new RecordingError('Could not finish loading the form.');
  });
}

type NodeForm = { id: number; action: string; name: string; build: string };

async function nodeForm(page: Page, nodeId: number): Promise<NodeForm> {
  await waitForFormDocument(page);
  const form = await page.evaluate(id => {
    if (document.readyState === 'loading' || location.pathname !== '/node/' + id + '/edit') return;
    const candidates = Array.from(document.forms).filter(form =>
      form.method === 'post' && form.action === location.href.split('#')[0]);
    const editor = candidates[0];
    if (candidates.length !== 1 || !editor) return;
    function hidden(name: string) {
      const field = editor?.elements.namedItem(name);
      if (field instanceof HTMLInputElement && field.type === 'hidden' &&
          field.name === name && !field.matches(':disabled')) return field.value;
    }
    const name = hidden('form_id');
    const build = hidden('form_build_id');
    if (name && /^node_[a-z0-9_]+_edit_form$/.test(name) && build && /^form-[a-zA-Z0-9_-]{43}$/.test(build))
      return { id, action: editor.action, name, build };
  }, nodeId);
  if (!form) throw new RecordingError('Expected one Drupal node edit form for the selected node.');
  return form;
}

async function formIdentity(request: Request, keys: string[], values: string[], task?: string, span?: true, node?: NodeForm) {
  const type = request.headers()['content-type'] ?? '';
  const mime = type.split(';')[0]?.trim().toLowerCase();
  const data = request.postData();
  if (
    !data ||
    data.length > bodyLimit ||
    (span && mime !== 'application/x-www-form-urlencoded') ||
    (mime !== 'application/x-www-form-urlencoded' && mime !== 'multipart/form-data')
  )
    throw new RecordingError('Cannot verify the submitted form.');
  const fields = await formFields(type, data);
  if (!fields.length) throw new RecordingError('Cannot verify the submitted form.');
  if (task && !isDeepStrictEqual(fields.filter(([name]) => name === 'task'), [['task', task]]))
    throw new RecordingError('Unexpected form task.');
  if (node && (request.url() !== node.action ||
      !isDeepStrictEqual(fields.filter(([name]) => name === 'form_id'), [['form_id', node.name]]) ||
      !isDeepStrictEqual(fields.filter(([name]) => name === 'form_build_id'), [['form_build_id', node.build]]) ||
      keys.includes('form_id') || keys.includes('form_build_id')))
    throw new RecordingError('The submitted Drupal form does not match the editor.');
  const ids: [string, string][] = [];
  for (const [name, value] of fields) {
    const index = keys.indexOf(name);
    if (index >= 0) {
      if (value !== values[index] || fields.filter(([key]) => key === name).length !== 1)
        throw new RecordingError('Unexpected value in the submitted form.');
      continue;
    }
    if (idNames.some(pattern => pattern.test(name.replace(/[\[\]]+$/, ''))))
      ids.push([name, node && name === 'form_build_id' ? '' : value]);
  }
  if (!keys.every((key) => fields.some(([name]) => name === key)))
    throw new RecordingError('Missing value in the submitted form.');
  if (span && !ids.some(([, value]) => value.trim())) return;
  if (ids.length) return createHash('sha256').update(JSON.stringify(node ? { drupalNodeId: node.id, ids } : ids)).digest('hex');
}

async function responseFor(request: Request) {
  const response = await withinLimit(request.response());
  if (response?.fromServiceWorker())
    throw new RecordingError(
      'Service worker response. Use --block-service-workers only if the editor works without it.',
    );
  return response;
}

async function writeFields(request: Request, allowResponse: boolean, replaying: boolean) {
  const type = request.headers()['content-type'] ?? '';
  const mime = type.split(';')[0]?.trim().toLowerCase();
  const data = request.postData();
  if (mime === 'application/json' && data === null) {
    const response = await responseFor(request);
    if (!response) return;
    const size = Number(await withinLimit(request.headerValue('content-length')));
    if (!Number.isSafeInteger(size) || size <= 0 || size > bodyLimit) return;
    if (!allowResponse)
      throw new RecordingError(
        replaying
          ? 'The recorded request body is no longer visible.'
          : 'JSON request body unavailable. Add a read helper if the save returns the edited fields.',
      );
    if (replaying && isConflict(response.status())) return 'conflict';
    if (
      !response.ok() ||
      !/^application\/json(?:;|$)/i.test(response.headers()['content-type'] ?? '') ||
      Number(response.headers()['content-length']) > bodyLimit
    )
      return;
    const text = await withinLimit(response.text());
    if (!text || text.length > bodyLimit) return;
    return { entries: jsonFields(text), source: 'response' as const };
  }
  if (!data || data.length > bodyLimit) return;
  if (mime === 'application/json') return { entries: jsonFields(data), source: 'json' as const };
  if (mime === 'application/x-www-form-urlencoded' || mime === 'multipart/form-data')
    return { entries: await formFields(type, data), source: 'form' as const };
}

async function matchWrite(
  page: Page,
  request: Request,
  origin: string,
  values: string[],
  allowResponse: boolean,
  expected?: string[],
) {
  try {
    if (
      !['POST', 'PUT', 'PATCH'].includes(request.method()) ||
      request.redirectedFrom() ||
      request.frame() !== page.mainFrame() ||
      new URL(request.url()).origin !== origin
    )
      return;
    const fields = await writeFields(request, allowResponse, !!expected);
    if (!fields) return;
    if (fields === 'conflict') return expected && { keys: expected, source: 'response' as const };
    const { entries, source } = fields;
    if (!entries.length) return;
    const keys: string[] = [];
    for (const [i, value] of values.entries()) {
      const matches = entries.filter(
        ([key, v]) => v === value && (!expected || expected[i] === key),
      );
      if (!matches.length && entries.every(([, v]) => typeof v === 'string')) return false;
      if (matches.length !== 1) return;
      const key = matches[0]![0];
      if (keys.includes(key) || entries.filter(([k]) => k === key).length !== 1) return;
      keys.push(key);
    }
    return { keys, source };
  } catch (e) {
    if (e instanceof RecordingError) throw e;
    return;
  }
}

function isWrite(request: Request, origin: string) {
  return (
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) &&
    new URL(request.url()).origin === origin
  );
}

async function resolveSelector(page: Page, { css, alternate }: Candidate) {
  if (!alternate) return css;
  const named = page.locator(alternate.css);
  try {
    await named.first().waitFor({ state: 'attached' });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new RecordingError('Missing data-name field after reopening the editor.');
    throw error;
  }
  const chosen = await named.or(page.locator(css)).evaluateAll(
    (elements, { css, alternate }) => {
      const [el] = elements;
      if (
        elements.length !== 1 ||
        !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ||
        el.type !== alternate.type ||
        !el.matches(alternate.css)
      )
        return;
      return el.matches(css) ? css : alternate.css;
    },
    { css, alternate },
  );
  if (!chosen) throw new RecordingError('Ambiguous field selector after reopening the editor.');
  return chosen;
}

function namedButtons(page: Page, { button, buttonScope, fields, span, buttonCss }: SaveButton & { fields: Field[] }) {
  if (span && buttonCss) return page.locator(buttonCss);
  const scope = buttonScope
    ? page.locator(fields[0]!.css).locator(buttonScope === 'form' ? 'xpath=ancestor::form[1]' : 'xpath=ancestor::fieldset[1]')
    : page;
  return scope.getByRole('button', { name: button, exact: true });
}

async function saveButton(
  page: Page,
  recording: SaveButton & { fields: Field[] } & Partial<Pick<Recording, 'formPost' | 'path' | 'formQuery' | 'task'>>,
  expected?: string[],
) {
  const { button, buttonCss, buttonScope, fields, span } = recording;
  const path = recording.formPost && !span ? recording.path : undefined;
  const selectors = fields.map((f) => f.css);
  const named = namedButtons(page, recording);
  const marker = span || buttonCss === undefined ? undefined : page.locator(buttonCss);
  const match = marker ? named.and(marker) : named;
  const mismatch = () => {
    const hint = path
      ? ' Check the field values, submit button and form destination.'
      : ' Check the field values and the button label and identifier.';
    return new RecordingError('The recorded Save button no longer matches the editor.' + hint);
  };
  function missing(error: unknown): never {
    if (page.isClosed()) throw error;
    throw mismatch();
  }
  if (marker) await match.waitFor({ state: 'attached', timeout: 2000 }).catch(missing);
  const inspector = await page.evaluateHandle(buttonInspector);
  if (span && buttonCss) {
    await page.waitForFunction(({ inspector, buttonCss, button }) => {
      const el = document.querySelector(buttonCss);
      return el && inspector.saveSpan(el) && inspector.label(el) === button;
    }, { inspector, buttonCss, button }, { timeout: 2000 }).catch(missing);
  }
  const ready = expected && !span ? match.and(page.getByRole('button', { disabled: false })) : match;
  const target = await ready.elementHandle().catch(missing);
  const matched = await match.evaluateAll(
    (elements, { target }) => elements.length === 1 && elements[0] === target,
    { target },
  );
  if (!matched) throw mismatch();
  const task = recording.task;
  const action = path && await target.evaluate((el, { inspector, selectors, task }) => {
    const control = inspector.toolbar(el, selectors);
    if (task && control?.task !== task) return;
    return inspector.destination(task ? control!.form : el)?.href;
  }, { inspector, selectors, task });
  if (path && (!action || queryDigest(new URL(action)) !== recording.formQuery)) throw mismatch();
  const guard = await target.evaluateHandle(
    (el, { inspector, button, buttonCss, buttonScope, selectors, expected, path, action, task, span }) => {
      const control = task ? inspector.toolbar(el, selectors) : undefined;
      function destination() {
        const current = task ? inspector.toolbar(el, selectors) : undefined;
        if (task && (current?.task !== task || current.form !== control?.form)) return;
        const url = inspector.destination(current?.form ?? el);
        return url?.pathname === path ? url?.href : undefined;
      }
      function valid() {
        if (path && (!action || destination() !== action)) return false;
        if (span && !inspector.saveSpan(el)) return false;
        if (inspector.label(el) !== button) return false;
        if (buttonCss) {
          const matches = document.querySelectorAll(buttonCss);
          if (matches.length !== 1 || matches[0] !== el) return false;
        }
        if (buttonScope && !inspector.grouped(el, selectors, buttonScope)) return false;
        if (!expected) return true;
        return selectors.every((css, i) => {
          const fields = document.querySelectorAll(css);
          const field = fields[0];
          return (
            fields.length === 1 &&
            (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
            field.value === expected[i]
          );
        });
      }
      if (!valid()) return;
      let clicked = false;
      if (expected) {
        if (path && (el instanceof HTMLButtonElement || el instanceof HTMLInputElement)) {
          const guardSubmit = (event: SubmitEvent) => {
            const validSubmitter = task ? inspector.proxy(event.submitter, control) : event.submitter === el;
            if (clicked && (!validSubmitter || destination() !== action)) {
              clicked = false;
              event.preventDefault();
            }
          };
          if (buttonScope === 'form') {
            window.addEventListener('submit', (event) => {
              if (!clicked || (event.submitter === el && destination() === action)) return;
              clicked = false;
              event.preventDefault();
              event.stopImmediatePropagation();
            }, true);
          }
          (control?.form ?? el.form)?.addEventListener('submit', guardSubmit);
          window.addEventListener('submit', guardSubmit);
        }
        let pressed = false;
        window.addEventListener('mousedown', (event) => {
          if (event.isTrusted) pressed = event.composedPath().includes(el);
        }, true);
        window.addEventListener('click', (event) => {
          if (!event.isTrusted) return;
          const onButton = event.composedPath().includes(el);
          if (!pressed && !onButton) return;
          pressed = false;
          if (!clicked && onButton && valid()) {
            clicked = true;
            return;
          }
          event.preventDefault();
          event.stopImmediatePropagation();
        }, true);
      }
      return () => clicked;
    },
    { inspector, button, buttonCss, buttonScope, selectors, expected, path, action, task, span },
  );
  if (!(await guard.evaluate((check) => !!check))) throw mismatch();
  return async () => {
    try {
      await target.click();
    } catch (error) {
      if (await target.evaluate((el) => !el.isConnected).catch(() => false)) throw mismatch();
      throw error;
    }
    const clicked = await guard.evaluate((check) => check?.()).catch(() => undefined);
    if (clicked === false) throw mismatch();
  };
}

async function input(page: Page, field: Field) {
  const control = page.locator(field.css);
  // Some editors render empty controls before loading their model.
  const end = Date.now() + 2000;
  let value = await control.inputValue();
  while (value === '' && Date.now() < end) {
    await wait(75);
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
class UnsupportedPlaywright extends RecordingError {}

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
  return (keys: string[], form = false) =>
    keys.map((key) => {
      const value = fields.get(key);
      if (value === undefined) throw new RecordingError('READ_FIELD_MISMATCH');
      return form ? value.replaceAll('\r\n', '\n') : value;
    });
}

function verify(values: string[], visible: string[]) {
  if (values.some((value, i) => value !== visible[i]))
    throw new RecordingError('Editor and stored values disagree.');
}

function isConflict(status: number | undefined): status is 409 | 412 {
  return status === 409 || status === 412;
}

async function acceptedStatus(request: Request, reader?: Reader) {
  const response = await responseFor(request);
  if (!response) return;
  const status = response.status();
  if (response.ok() || isConflict(status)) return status;
  if (status === 301) {
    const next = request.redirectedTo();
    if (
      request.method() !== 'POST' ||
      !request.isNavigationRequest() ||
      next?.method() !== 'GET' ||
      new URL(next.url()).origin !== new URL(request.url()).origin ||
      !(await responseFor(next))?.ok()
    )
      return;
    if (!reader)
      throw new RecordingError('Use a read helper to verify a form saved with HTTP 301.');
    return status;
  }
  const location = response.headers().location;
  if (
    (status === 302 || status === 303) &&
    location &&
    new URL(location, request.url()).origin === new URL(request.url()).origin
  )
    return status;
}

async function readEditor<T>(
  context: BrowserContext,
  url: string,
  open: Opener | undefined,
  inspect: (page: Page) => Promise<T>,
  background: ReturnType<typeof backgroundRule>,
  onBackgroundWrite: SaveHooks['onBackgroundWrite'],
) {
  const origin = localUrl(url).origin;
  const page = await visit(context, url, open);
  let wrote = false;
  page.on('request', (request) => {
    if (background?.matches(request, page)) onBackgroundWrite?.();
    else if (isWrite(request, origin)) wrote = true;
  });
  let result: T;
  try {
    result = await inspect(page);
  } finally {
    await page.close();
  }
  if (wrote) throw new RecordingError('Unexpected write from a verification tab.');
  return result;
}

export async function capture(
  context: BrowserContext,
  url: string,
  edit: (page: Page) => Promise<void>,
  open?: Opener,
  reader?: Reader,
  { drupalNodeId, verifyWrites, beforeSave, backgroundForm, onBackgroundWrite }: SaveHooks = {},
): Promise<{ recording: Recording; target: string }> {
  if (beforeSave !== undefined && typeof beforeSave !== 'function')
    throw new RecordingError('Expected a beforeSave helper.');
  if (verifyWrites !== undefined && (typeof verifyWrites !== 'function' || !reader))
    throw new RecordingError('Use verifyWrites with a read helper.');
  if (drupalNodeId !== undefined && (!Number.isSafeInteger(drupalNodeId) || drupalNodeId < 1 || !reader || verifyWrites))
    throw new RecordingError('Use a positive Drupal node ID with read and a single form submission.');
  const origin = localUrl(url).origin;
  const background = backgroundRule(backgroundForm, origin);
  if (background && !reader) throw new RecordingError('Use a read helper with a background form.');
  const page = await visit(context, url, open);
  const clicks: Click[] = [];
  const writes: Request[] = [];
  let beforeClick = 0;
  let atNavigation: number | undefined;
  function writeSummary() {
    if (writes.length < 2) return '';
    const events = writes.slice(0, 4).map((request, i) => {
      if (i < beforeClick) return request.method() + ' before click';
      if (atNavigation !== undefined && i >= atNavigation)
        return request.method() + ' after navigation';
      return request.method() + ' after click';
    });
    if (writes.length > events.length) events.push('…');
    return ` Observed ${writes.length} writes (${events.join(', ')}).`;
  }
  let batch: WriteBatch | undefined;
  async function checkWrites(values: string[]) {
    if (batch && writes.length === batch.steps.length) return;
    if (writes.length < 2) return;
    let detail = '';
    if (writes.length === 2) {
      const [first, second] = await Promise.all(
        writes.map(
          (request) => request.postDataBuffer() && matchWrite(page, request, origin, values, false),
        ),
      );
      if (writes.length === 2 && ((first && second === false) || (second && first === false))) {
        const index = first ? 0 : 1;
        detail = ` Both values matched request ${index + 1} of 2 (${writes[index]!.method()}).`;
      }
    }
    throw new RecordingError(
      'Multiple writes observed.' +
        detail +
        ' Check each request. Use read and verifyWrites for a known group or concurrentEdit() for separate updates.' +
        writeSummary(),
    );
  }
  try {
    let submitted = false;
    let intercepted = false;
    await page.exposeBinding('spRecord', ({ frame }, value: Click | 'submitted' | 'intercepted') => {
      if (frame !== page.mainFrame()) return;
      if (value === 'submitted') submitted = true;
      else if (value === 'intercepted') intercepted = true;
      else {
        if (!value.span && !writes.length && clicks.length === 1 && clicks[0]?.span) clicks.pop();
        clicks.push(value);
      }
    });
    await page.evaluate(listen, await page.evaluateHandle(buttonInspector));
    page.on('framenavigated', (frame) => {
      if (clicks.length && frame === page.mainFrame()) atNavigation ??= writes.length;
    });
    page.on('request', (r) => {
      if (background?.matches(r, page)) {
        onBackgroundWrite?.();
        return;
      }
      if (isWrite(r, origin)) {
        if (!clicks.length) beforeClick++;
        writes.push(r);
      }
    });
    const before = reader && (await snapshot(context, url, reader));
    const node = drupalNodeId === undefined ? undefined : await nodeForm(page, drupalNodeId);
    await edit(page);
    await wait(writeWindowMs);
    if (beforeClick)
      throw new RecordingError(
        clicks.length === 0
          ? 'A write was observed without a recognized button click. Use a Save button to record the edit.'
          : 'A write started before a button click was recorded. Check for autosave or background requests.' +
              writeSummary(),
      );
    if (background && writes.some(request => new URL(request.url()).pathname === background.path))
      throw new RecordingError('Unexpected write at the background form path. Check the fields and use a separate path for saves.');
    const click = clicks[0];
    const repeatedSubmit = verifyWrites && clicks.length === 2 && submitted &&
      clicks[1]?.repeat && click?.submitUrl && writes.at(-1)?.isNavigationRequest() &&
      isDeepStrictEqual({ ...click, repeat: true }, clicks[1]);
    if (click?.task && clicks[1]?.delegated && writes.length > 1)
      throw new RecordingError('A delegated toolbar save requires a single form POST.');
    const delegated = click?.task && reader && submitted && clicks.length === 2 &&
      clicks[1]?.delegated && click.submitUrl === clicks[1].submitUrl &&
      isDeepStrictEqual(click.fields, clicks[1].fields) && writes.length === 1 && writes[0]?.isNavigationRequest();
    if (
      (clicks.length !== 1 && !repeatedSubmit && !delegated) ||
      !click ||
      click.fields.length !== 2 ||
      !/^(?:[\ue000-\uf8ff] )?(save|update|apply|submit)\b/i.test(click.button)
    )
      throw new RecordingError('Expected two identifiable text fields and one Save click.');
    if (click.span && (!reader || writes.length !== 1))
      throw new RecordingError('A non-button Save requires read and one XHR form POST.');
    const values = click.fields.map((f) => f.after);
    if (
      values.some((v) => !v) ||
      click.fields.some((f) => !f.before || f.before === f.after) ||
      new Set(values).size !== 2 ||
      new Set(click.fields.map((f) => f.css)).size !== 2
    )
      throw new RecordingError('Use two distinct values and controls.');
    if (verifyWrites) {
      const requests = writes.slice();
      if (requests.length < 2 || requests.length > 4)
        throw new RecordingError('Expected two to four writes for verifyWrites.');
      const matches = await Promise.all(requests.map((request) =>
        matchWrite(page, request, origin, values, false),
      ));
      const primary = matches.findIndex(Boolean);
      const main = matches[primary];
      if (!main || matches.some((match, i) => i !== primary && match !== false))
        throw new RecordingError('Cannot identify one primary write in the group.');
      for (const [i, request] of requests.entries()) {
        if (i === primary) continue;
        if (request.headers()['content-type']?.toLowerCase().startsWith('multipart/') && !multipartFields(request))
          throw new RecordingError('Cannot verify a multipart companion request.');
        const fields = await writeFields(request, false, false);
        if (!fields || fields === 'conflict' || fields.entries.some(([key, value]) =>
          main.keys.includes(key) || typeof value !== 'string' || values.includes(value)))
          throw new RecordingError('A companion request may overlap the primary write.');
      }
      batch = { primary, steps: requests.map((request, i) => writeFingerprint(request, i === primary)) };
    }
    const req = writes[batch?.primary ?? 0];
    if (!req) throw new RecordingError('No same-origin HTTP write observed after the click.');
    await checkWrites(values);
    const match = await matchWrite(page, req, origin, values, !!reader);
    const status = match ? await acceptedStatus(req, reader) : undefined;
    if (isConflict(status)) await wait(writeWindowMs);
    await checkWrites(values);
    if (!match || !status) throw new RecordingError('No unique successful write for these fields.');
    if (isConflict(status)) throw new WriteConflict(status, 'demonstration');
    if (batch && verifyWrites) {
      const verified = await verifyBatch(page, writes.slice(), batch, verifyWrites, 'capture');
      if (!verified) throw new RecordingError('Could not verify all writes.');
      batch = verified;
    }
    const { keys, source } = match;
    if (before)
      verify(
        before(keys, source === 'form'),
        click.fields.map((field) => field.before),
      );
    await readEditor(context, url, open, async (fresh) => {
      if (drupalNodeId !== undefined) await nodeForm(fresh, drupalNodeId);
      for (const f of click.fields) {
        f.css = await resolveSelector(fresh, f);
        if ((await input(fresh, f)) !== f.after)
          throw new RecordingError('Recorded changes did not persist.');
      }
      if (click.span) return;
      const matches = await namedButtons(fresh, click).count();
      if (!click.buttonCss && !click.buttonScope && (click.repeated || matches > 1)) {
        throw new RecordingError(
          'Multiple buttons share this name. Use a stable, non-sensitive data-testid or a simple id.',
        );
      }
      if (matches) await saveButton(fresh, click);
    }, background, onBackgroundWrite);
    let identity: string | undefined;
    let formQuery: string | undefined;
    const task = delegated ? click.task : undefined;
    const xhr = !!click.span || (click.buttonScope === 'form' && !req.isNavigationRequest());
    if (xhr && ((!click.span && !intercepted) || !reader || req.method() !== 'POST' || req.resourceType() !== 'xhr'))
      throw new RecordingError('Expected a form POST with a read helper for the recorded Save button.');
    if (node && (!req.isNavigationRequest() || req.method() !== 'POST' || task || batch))
      throw new RecordingError('Expected one native Drupal node form submission.');
    if (req.isNavigationRequest() || xhr) {
      const target = new URL(req.url());
      if (!click.span && ((!xhr && !submitted) || !click.submitUrl || (target.search && !reader) ||
          click.submitUrl.split('#')[0] !== target.href.split('#')[0]))
        throw new RecordingError(
          'Use a stable native form POST destination and a read helper for query parameters.',
        );
      formQuery = queryDigest(target);
      identity = await formIdentity(req, keys, values, task, click.span, node);
      if (click.span && !identity)
        throw new RecordingError('A non-button Save needs a record ID in the submitted form.');
    }
    if (reader) {
      const after = await snapshot(context, url, reader);
      verify(after(keys, source === 'form'), values);
    }
    await checkWrites(values);
    // The full write URL may carry a token, so keep it out of the saved recording.
    return {
      target: req.url(),
      recording: {
        fields: click.fields.map(({ css, before, after }) => ({ css, before, after })),
        button: click.button,
        ...(click.buttonCss && { buttonCss: click.buttonCss }),
        ...(click.buttonScope && { buttonScope: click.buttonScope }),
        ...(click.span && { span: true as const }),
        keys,
        ...(batch && { batch }),
        ...(background && { background: background.digest }),
        ...(beforeSave && { beforeSave: true as const }),
        ...(reader && { requiresReader: true }),
        ...(reader && source !== 'json' && { matchedBy: source }),
        url,
        method: req.method(),
        ...(req.isNavigationRequest() && { formPost: true as const }),
        ...(xhr && { formPost: 'xhr' as const }),
        ...(drupalNodeId && { drupalNodeId }),
        ...(identity && { formIdentity: identity }),
        ...(formQuery && { formQuery }),
        ...(task && { task }),
        path: new URL(req.url()).pathname,
      },
    };
  } finally {
    await page.close();
  }
}

function recordedState(field: Field, value: string | undefined) {
  return value === field.before ? 'original' : value === field.after ? 'demonstrated' : 'changed';
}

export async function inspectRecording(
  context: BrowserContext,
  r: Recording,
  reader: Reader,
  { open, backgroundForm, drupalNodeId }: Pick<SaveHooks, 'backgroundForm' | 'drupalNodeId'> & { open?: Opener } = {},
) {
  const origin = localUrl(r.url).origin;
  const rule = backgroundRule(backgroundForm, origin);
  const delay = settleDelay(r.settleMs);
  if (typeof reader !== 'function' || rule?.digest !== r.background || drupalNodeId !== r.drupalNodeId ||
      r.fields?.length !== 2 || r.keys?.length !== 2 || new Set(r.keys).size !== 2 ||
      r.fields.some(field => !field.css || typeof field.before !== 'string' ||
        typeof field.after !== 'string' || field.before === field.after))
    throw new RecordingError('Use a two-field recording with its original helpers.');
  let wrote = false;
  const page = await openForInspection(context, r.url, open, page => {
    page.on('request', request => {
      if (isWrite(request, origin) && !rule?.matches(request, page)) wrote = true;
    });
  });
  const read = async () => {
    const pick = await snapshot(context, r.url, reader);
    return pick(r.keys, r.matchedBy === 'form');
  };
  let editor: string[];
  let stored: string[];
  try {
    if (wrote) throw new RecordingError('Unexpected write while opening the editor. Check setup and login.');
    if (drupalNodeId !== undefined) {
      const node = await nodeForm(page, drupalNodeId);
      if (queryDigest(new URL(node.action)) !== r.formQuery)
        throw new RecordingError('The Drupal node form destination changed.');
    }
    stored = await read();
    editor = await Promise.all(r.fields.map(field => input(page, field))).catch(() => {
      throw new RecordingError('Could not read both recorded inputs.');
    });
  } finally {
    await page.close();
  }
  await wait(delay);
  if (wrote) throw new RecordingError('Unexpected write from a verification tab.');
  if (!isDeepStrictEqual(stored, await read()))
    throw new RecordingError('The record changed during inspection.');
  const states = (values: string[]) => r.fields.map((field, i) => recordedState(field, values[i]));
  return {
    editor: states(editor),
    stored: states(stored),
    agree: editor.map((value, i) => value === stored[i]),
  };
}

/** Read which of the recorded values each field holds. Never saves. */
export async function leftover(
  context: BrowserContext,
  r: Recording,
  open?: Opener,
  reader?: Reader,
  { backgroundForm, onBackgroundWrite }: SaveHooks = {},
) {
  const background = backgroundRule(backgroundForm, localUrl(r.url).origin);
  if (background?.digest !== r.background || (background && !reader))
    throw new RecordingError('Use the recorded background form and a read helper.');
  if ((r.requiresReader || r.matchedBy === 'response') && !reader)
    throw new RecordingError('A read helper is required.');
  const delay = settleDelay(r.settleMs);
  const values = await readEditor(context, r.url, open, async (page) => {
    if (reader) {
      const pick = await snapshot(context, r.url, reader);
      return pick(r.keys, r.matchedBy === 'form');
    }
    const inputs: string[] = [];
    for (const field of r.fields) inputs.push(await input(page, field));
    return inputs;
  }, background, onBackgroundWrite);
  if (reader) {
    await wait(delay);
    const stored = await snapshot(context, r.url, reader);
    const current = stored(r.keys, r.matchedBy === 'form');
    if (current.some((value, i) => value !== values[i]))
      throw new RecordingError('The record changed while closing the verification tab.');
  }
  return r.fields.map((field, i) => recordedState(field, values[i]));
}

async function sameEditRetry(write: Request, retry: Request, key: string, value: string) {
  const body = write.postDataBuffer();
  const repeated = retry.postDataBuffer();
  if (
    !['PUT', 'PATCH'].includes(write.method()) ||
    retry.method() !== write.method() ||
    retry.url() !== write.url() ||
    retry.frame() !== write.frame() ||
    retry.redirectedFrom() ||
    !/^application\/json(?:;|$)/i.test(write.headers()['content-type'] ?? '') ||
    retry.headers()['content-type'] !== write.headers()['content-type'] ||
    !body ||
    !repeated ||
    !body.equals(repeated) ||
    body.toString() !== JSON.stringify({ [key]: value })
  )
    return false;
  return (await responseFor(retry))?.ok() === true;
}

export async function replay(
  context: BrowserContext,
  r: Recording,
  scenario: EditCase,
  open?: Opener,
  reader?: Reader,
  expectedStart?: RecordedPair,
  { drupalNodeId, verifyWrites, beforeSave, backgroundForm, onBackgroundWrite, isRejected }: SaveHooks & {
    isRejected?: (response: Response) => boolean | Promise<boolean>;
  } = {},
) {
  if (isRejected !== undefined && (typeof isRejected !== 'function' || !reader))
    throw new RecordingError('Use isRejected with a read helper.');
  if (drupalNodeId !== r.drupalNodeId || (drupalNodeId !== undefined &&
      (!Number.isSafeInteger(drupalNodeId) || drupalNodeId < 1 || !reader || !r.requiresReader || !r.formIdentity ||
       r.path !== '/node/' + drupalNodeId + '/edit' || r.formPost !== true || r.task || r.batch)))
    throw new RecordingError('Use the recorded Drupal node ID and a read helper.');
  if (r.beforeSave && typeof beforeSave !== 'function')
    throw new RecordingError('A beforeSave helper is required.');
  const background = backgroundRule(backgroundForm, localUrl(r.url).origin);
  if (background?.digest !== r.background || (background && (!reader || r.path === background.path)))
    throw new RecordingError('Use the recorded background form and a read helper.');
  const batch = r.batch;
  if (batch !== undefined && (!batch || !validBatch(batch) || !reader || typeof verifyWrites !== 'function'))
    throw new RecordingError('A verified group of writes requires read and verifyWrites helpers.');
  if ((r.requiresReader || r.matchedBy === 'response') && !reader)
    throw new RecordingError('A read helper is required.');
  if (!editCases.includes(scenario))
    throw new TypeError('Choose a scenario from stateprint.editCases.');
  if (expectedStart !== undefined && (
    !Array.isArray(expectedStart) || expectedStart.length !== 2 ||
    !Array.from(expectedStart).every((value) => value === 'original' || value === 'demonstrated')
  )) throw new TypeError('Expected two recorded starting values.');
  const delay = settleDelay(r.settleMs);
  const origin = localUrl(r.url).origin;
  if (
    !['POST', 'PUT', 'PATCH'].includes(r.method) ||
    (r.buttonScope === 'form' && !r.formPost) ||
    (r.span !== undefined && (r.span !== true || r.buttonScope || !r.buttonCss ||
      !r.formIdentity || r.formPost !== 'xhr' || batch)) ||
    (r.task !== undefined && (r.formPost !== true || !r.requiresReader ||
      typeof r.task !== 'string' || !/^[a-z][a-z0-9_-]*\.(apply|save)$/i.test(r.task))) ||
    (r.formQuery !== undefined &&
      (!r.formPost || !r.requiresReader || typeof r.formQuery !== 'string' || !/^[a-f0-9]{64}$/.test(r.formQuery))) ||
    (r.formIdentity !== undefined &&
      (!r.formPost || typeof r.formIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(r.formIdentity))) ||
    (r.formPost !== undefined && (r.method !== 'POST' ||
      (r.formPost !== true && !(r.formPost === 'xhr' && (r.buttonScope === 'form' || r.span) && r.requiresReader)))) ||
    typeof r.path !== 'string' || !r.path.startsWith('/') || /[?#]/.test(r.path)
  ) throw new RecordingError('Invalid recorded write destination.');
  const [a, b] = r.fields;
  if (!a || !b || r.fields.length !== 2 || r.keys?.length !== 2)
    throw new RecordingError('Expected two fields.');
  const pending = new Set<Request>();
  const precededBy = new WeakMap<Request, Request>();
  let retriedAfter: 409 | 412 | undefined;
  let saveStatus: number | undefined;
  let rejectionReported = false;
  let observed: ObservedPair | undefined;
  let blocked: false | 'ids' | 'unexpected' = false;
  function checkWrites() {
    if (blocked && batch) throw new RecordingError('Blocked an unexpected write in the group.');
    if (blocked === 'ids' && !r.formIdentity)
      throw new RecordingError('Blocked a form submission with IDs missing from the recording. Record the edit again.');
    if (blocked === 'ids')
      throw new RecordingError('Blocked a form submission because the submitted ID fields changed. Check the record and any rotating hidden IDs.');
    if (blocked)
      throw new RecordingError('Blocked a form submission with an unexpected destination, transport or payload.');
    if (pending.size) throw new RecordingError('Unexpected write observed.');
  }
  const builds = new WeakMap<Page, NodeForm>();
  const load = async () => {
    const page = await visit(context, r.url, open);
    let conflict: Request | undefined;
    page.on('response', (response) => {
      if (isConflict(response.status())) conflict = response.request();
    });
    page.on('request', (request) => {
      if (!isWrite(request, origin)) return;
      if (background?.matches(request, page)) {
        onBackgroundWrite?.();
        return;
      }
      if (conflict) precededBy.set(request, conflict);
      pending.add(request);
    });
    if (drupalNodeId !== undefined) {
      try {
        const node = await nodeForm(page, drupalNodeId);
        if (queryDigest(new URL(node.action)) !== r.formQuery)
          throw new RecordingError('The Drupal node form destination changed.');
        builds.set(page, node);
      } catch (error) {
        await page.close();
        throw error;
      }
    }
    return page;
  };
  const inspect = async (p: Page) => ({
    a: await input(p, a),
    b: await input(p, b),
  });
  async function verifyState(state: { a: string; b: string }) {
    if (reader) {
      const stored = await snapshot(context, r.url, reader);
      verify(stored(r.keys, r.matchedBy === 'form'), [state.a, state.b]);
    }
    return state;
  }
  const read = async (final = false) => {
    checkWrites();
    if (!reader && final && r.settleMs !== undefined) await wait(delay);
    const p = await load();
    const state = await inspect(p).finally(async () => {
      await p.close();
      checkWrites();
    });
    if (reader && final) await wait(delay);
    await verifyState(state);
    if (retriedAfter && (state.a !== a.before || state.b !== b.before))
      throw new RecordingError('Could not confirm both changes after a conflict retry.');
    observed = [recordedState(a, state.a), recordedState(b, state.b)];
    return state;
  };
  async function submitWrites(page: Page, click: () => Promise<void>, expected: string[]) {
    if (await page.evaluate(() => !!navigator.serviceWorker?.controller))
      throw new RecordingError('A service worker controls the editor. Use --block-service-workers.');
    const node = builds.get(page);
    if (drupalNodeId !== undefined && (!node || !isDeepStrictEqual(node, await nodeForm(page, drupalNodeId))))
      throw new RecordingError('The Drupal node form changed after opening the editor.');
    const requests: Request[] = [];
    const primary = batch?.primary ?? 0;
    let notify: () => void;
    const submitted = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let landed = false;
    page.on('framenavigated', (frame) => {
      if (requests[primary]?.isNavigationRequest() && frame === page.mainFrame()) landed = true;
    });
    await page.route('**/*', async (route, request) => {
      if (!blocked && background?.matches(request, page)) return route.fallback();
      const navigation = request.isNavigationRequest();
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        if (requests[primary] || !navigation || request.frame() !== page.mainFrame())
          return route.fallback();
      }
      const url = new URL(request.url());
      if (landed && !navigation && url.origin !== origin) return route.fallback();
      const index = requests.length;
      const main = index === primary;
      const sameStep = batch ? writeFingerprint(request, main) === batch.steps[index] : main;
      if (!blocked && sameStep && url.origin === origin && request.frame() === page.mainFrame()) {
        requests.push(request);
        let matches = !navigation && ['xhr', 'fetch'].includes(request.resourceType());
        if (main && r.formPost) {
          const transport = r.formPost === 'xhr' ? !navigation && request.resourceType() === 'xhr' : navigation;
          matches = transport && request.method() === 'POST' && url.pathname === r.path &&
            queryDigest(url) === r.formQuery;
          if (matches) {
            const id = await formIdentity(request, r.keys, expected, r.task, r.span, node).catch(() => null);
            matches = id !== null && id === r.formIdentity;
            if (!matches && id !== null) blocked ||= 'ids';
          }
        }
        if (matches && !blocked) {
          if (index + 1 === (batch?.steps.length ?? 1)) notify();
          return route.fallback();
        }
      }
      blocked ||= 'unexpected';
      notify();
      await route.abort();
    });
    checkWrites();
    const [result] = await Promise.all([withinLimit(submitted), click()]);
    if (blocked) checkWrites();
    if (batch) {
      for (const request of requests) {
        if (result === null || request !== requests[primary]) pending.delete(request);
      }
    }
    if (result === null || !requests[primary])
      throw new RecordingError(batch ? 'Missing a recorded write.' : 'No form submission observed.');
    return requests;
  }
  async function save(
    p: Page,
    changes: [Field, string][],
    phase: 'reset' | 'first-save' | 'second-save',
  ) {
    const values = changes.map(([, v]) => v);
    const keys = changes.map(([f]) => r.keys[r.fields.indexOf(f)]!);
    function checkEditor() {
      if (new URL(p.url()).origin !== origin) throw new RecordingError('Unexpected origin.');
      checkWrites();
    }
    checkEditor();
    if (r.beforeSave && beforeSave) {
      const ready = await withinLimit(Promise.resolve(beforeSave(p)).then(() => true));
      if (!ready) throw new RecordingError('Timed out waiting for beforeSave.');
      checkEditor();
    }
    const expected = r.fields.map((field) => {
      if (phase === 'reset') return field.after;
      if (phase === 'second-save' && scenario.startsWith('serial:')) return field.before;
      return field === changes[0]![0] ? field.before : field.after;
    });
    const click = await saveButton(p, r, expected);
    checkEditor();
    const requests = r.formPost || batch
      ? await submitWrites(p, click, expected)
      : [(await Promise.all([p.waitForRequest((q) => isWrite(q, origin) && !background?.matches(q, p)), click()]))[0]];
    const write = requests[batch?.primary ?? 0];
    if (
      !write ||
      !pending.delete(write) ||
      write.method() !== r.method ||
      new URL(write.url()).pathname !== r.path ||
      !(await matchWrite(p, write, origin, values, r.matchedBy === 'response', keys))
    )
      throw new RecordingError('Write failed.');
    const status = await acceptedStatus(write, reader);
    if (!status) throw new RecordingError('Write failed.');
    if (
      batch && verifyWrites && !isConflict(status) &&
      !(await verifyBatch(p, requests, batch, verifyWrites, 'replay'))
    )
      throw new RecordingError('Could not verify all writes.');
    await wait(writeWindowMs);
    const [retry] = pending;
    if (
      !batch &&
      isConflict(status) &&
      reader &&
      phase === 'second-save' &&
      scenario.startsWith('stale:') &&
      pending.size === 1 &&
      retry &&
      precededBy.get(retry) === write &&
      (await sameEditRetry(write, retry, keys[0]!, values[0]!))
    ) {
      pending.delete(retry);
      retriedAfter = status;
      await wait(writeWindowMs);
      checkWrites();
      return;
    }
    checkWrites();
    if (isConflict(status)) throw new WriteConflict(status, phase);
    if (!batch && isRejected && status === 200 && phase === 'second-save' && scenario.startsWith('stale:')) {
      const response = await responseFor(write);
      if (response) {
        const check = Promise.resolve().then(() => isRejected(response));
        rejectionReported = await withinLimit(check).catch(() => false) === true;
      }
      checkWrites();
    }
    if (phase !== 'reset') saveStatus = status;
  }
  const p = await load();
  try {
    const state = await verifyState(await inspect(p));
    const first = recordedState(a, state.a);
    const second = recordedState(b, state.b);
    if (first === 'changed' || second === 'changed')
      throw new RecordingError('Unexpected starting values.');
    if (expectedStart !== undefined && (expectedStart[0] !== first || expectedStart[1] !== second))
      throw new RecordingError('The record changed before the next scenario.');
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
    checkWrites();
  }
  if (r.settleMs !== undefined) await wait(delay);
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
  let closeFailed = false;
  const result = await concurrentEdit({
    scenario,
    confirmAfterMs: 250,
    open: load,
    inspect,
    read,
    first: change('a', a),
    second: change('b', b),
    close: async (page) => {
      try {
        await page.close();
      } catch (error) {
        closeFailed = true;
        throw error;
      }
    },
  })
    .catch(async (error) => {
      if (!(error instanceof ConcurrentEditError)) throw error;
      if (error.code === 'UNSTABLE_RESULT')
        throw new RecordingError('The result changed during confirmation.');
      if (error.code === 'OVERWRITTEN' && error.confirmed) {
        if (closeFailed) throw new RecordingError('Could not close both editors.');
        const current = await read(true);
        const overwritten = scenario.endsWith(':first')
          ? current.a === a.after && current.b === b.before
          : current.a === a.before && current.b === b.after;
        if (!overwritten) throw new RecordingError('The result changed after closing the editors.');
      }
      if (
        rejectionReported && error.code === 'SECOND_SAVE_MISMATCH' &&
        error.phase === 'persisted' && error.confirmed && !closeFailed
      ) {
        const unchanged: RecordedPair = scenario === 'stale:first'
          ? ['original', 'demonstrated']
          : ['demonstrated', 'original'];
        if (isDeepStrictEqual(observed, unchanged)) {
          const checked = await read(true).catch(() => null);
          if (checked && isDeepStrictEqual(observed, unchanged)) throw new SaveRejected(error, unchanged);
          throw new SaveMismatch(error, 200, unchanged);
        }
      }
      const serialLoss =
        error.code === 'OVERWRITTEN' && error.confirmed && scenario.startsWith('serial:');
      if (
        saveStatus !== undefined &&
        observed &&
        (error.code === 'FIRST_SAVE_MISMATCH' || error.code === 'SECOND_SAVE_MISMATCH' || serialLoss)
      )
        throw new SaveMismatch(error, saveStatus, observed);
      throw error;
    })
    .finally(checkWrites);
  const current = await read(true);
  if (current.a !== a.before || current.b !== b.before)
    throw new RecordingError('The result changed after closing the editors.');
  return { ...result, ...(retriedAfter && { retriedAfter }) };
}
