import { splitInputs } from './edit-helper.js';
import { editorCalls, factoryImport, type EditorPlan } from './editor.js';
import { findReadAssertion, inferReader } from './infer-reader.js';
import {
  defaultReadTiming,
  describeTiming,
  editorTiming,
  validateReader,
  type ReadHelper,
} from './read-helper.js';
import type TS from 'typescript';

function compiler(): typeof TS {
  for (const id of ['typescript', 'typescript5']) {
    try {
      if (require(id + '/package.json').name !== 'typescript') continue;
      const api = require(id);
      if (
        typeof api.createSourceFile === 'function' &&
        typeof api.isStringLiteralLike === 'function'
      )
        return api;
    } catch {
      continue;
    }
  }
  throw new Error('Install the CLI compiler with npm install -D typescript5@npm:typescript@5.9.3');
}
const ts = compiler();

export function syntax(source: string) {
  return { ts, file: parse(source) };
}

export type Options = {
  explore?: boolean;
  inferRead?: boolean;
  runtime?: boolean;
  dom?: boolean;
  runtimeTrimmed?: boolean;
  pageObject?: string;
  editHelper?: string;
  dependency?: { source: string; specifier: string };
  reader?: ReadHelper;
  readTiming?: typeof defaultReadTiming;
  editLine?: number;
  reopenHelper?: string;
  ready?: string;
  reopen?: string;
  title?: string;
  save?: string;
  cleanup?: string;
};
type Pair = {
  editor: EditorPlan;
  edits: Edit[];
  tail: readonly TS.Statement[];
  reveal: string;
  partial: boolean;
  click: string;
  prefix: string;
  cleanup: string;
};

function parse(source: string) {
  const file = ts.createSourceFile('input.ts', source, ts.ScriptTarget.Latest, true);
  if ((file as TS.SourceFile & { parseDiagnostics: TS.Diagnostic[] }).parseDiagnostics.length)
    throw new Error('Cannot parse this spec as TypeScript.');
  return file;
}

function awaited(node?: TS.Statement) {
  if (!node || !ts.isExpressionStatement(node) || !ts.isAwaitExpression(node.expression)) return;
  const call = node.expression.expression;
  if (ts.isCallExpression(call)) return call;
}

// A save helper can return a response used by a later assertion.
function capturedCall(stmt: TS.Statement) {
  if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const) ||
    stmt.declarationList.declarations.length !== 1) return;
  const init = stmt.declarationList.declarations[0]!.initializer;
  if (init && ts.isAwaitExpression(init) && ts.isCallExpression(init.expression)) return init.expression;
}

function method(call?: TS.CallExpression) {
  if (call && ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
}

function literal(node?: TS.Node) {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

const sensitive = /password|secret|token|passcode|credential|api[\s_-]?key|\b(?:pwd|pass|pin)\b/i;

type Edit = { line: number; field: string; value: string; text?: string; toggle: boolean };

function role(call: TS.CallExpression | undefined, kind: string) {
  if (!call || method(call) !== 'click' || call.arguments.length) return;
  let target = (call.expression as TS.PropertyAccessExpression).expression;
  if (ts.isCallExpression(target) && ['first', 'nth'].includes(method(target) ?? ''))
    target = (target.expression as TS.PropertyAccessExpression).expression;
  if (
    ts.isCallExpression(target) &&
    target.expression.getText() === 'page.getByRole' &&
    literal(target.arguments[0]) === kind
  )
    return target;
}

// A nested locator in filter({ has }) would still reference the original tab.
function scopedLocator(expr: TS.Expression, locals: Map<string, TS.Expression>) {
  const seen = new Set<string>();
  function simple(n: TS.Node): boolean {
    if (ts.isObjectLiteralExpression(n))
      return n.properties.every(
        (p) =>
          ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && simple(p.initializer),
      );
    return (
      ts.isStringLiteralLike(n) ||
      ts.isNumericLiteral(n) ||
      ts.isRegularExpressionLiteral(n) ||
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.FalseKeyword
    );
  }
  function resolve(n: TS.Expression): string | undefined {
    if (ts.isIdentifier(n)) {
      if (n.text === 'page') return 'page';
      const initializer = locals.get(n.text);
      if (!initializer || seen.has(n.text)) return;
      seen.add(n.text);
      return resolve(initializer);
    }
    if (
      !ts.isCallExpression(n) ||
      !ts.isPropertyAccessExpression(n.expression) ||
      !/^(?:locator|getBy(?:Role|Label|TestId|Text|Placeholder|Title|AltText)|first|last|nth|filter)$/.test(
        n.expression.name.text,
      ) ||
      !n.arguments.every(simple)
    )
      return;
    const parent = n.expression.expression;
    const base = resolve(parent);
    if (base) return base + n.getText().slice(parent.getWidth());
  }
  const value = resolve(expr);
  return value && value !== 'page' ? value : '';
}

function actionTarget(expr: TS.Expression, locals: Map<string, TS.Expression>) {
  const seen = new Set<string>();
  let current: TS.Expression | undefined = expr;
  while (current) {
    if (ts.isIdentifier(current) && !seen.has(current.text)) {
      seen.add(current.text);
      current = locals.get(current.text);
    } else if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      if (!['first', 'last', 'nth'].includes(current.expression.name.text)) return current;
      current = current.expression.expression;
    } else break;
  }
}

function pair(
  body: TS.Block,
  options: Options,
  outer: Map<string, TS.Expression> | undefined,
  setupCalls: EditorPlan,
): Pair {
  const lines = body.statements;
  const locals = new Map(outer);
  const editor = options.explore ? editorCalls(ts, locals, setupCalls, sensitive, options) : undefined;
  const edits: Edit[] = [];
  const moved: string[] = [];
  let start = -1;
  let reveal = '';
  let skipped = false;
  const file = body.getSourceFile();

  function locator(expr: TS.Expression) {
    const target = ts.isIdentifier(expr) ? locals.get(expr.text) : expr;
    if (options.explore && target) {
      const factory = /^(\w+)\(page\)\s*\./.exec(target.getText())?.[1];
      if (
        factory &&
        !locals.has(factory) &&
        file.statements.some(
          (stmt) =>
            ts.isVariableStatement(stmt) &&
            !!(stmt.declarationList.flags & ts.NodeFlags.Const) &&
            stmt.declarationList.declarations.some((d) => {
              const fn = d.initializer;
              return (
                d.name.getText() === factory &&
                fn &&
                ts.isArrowFunction(fn) &&
                fn.parameters.length === 1 &&
                fn.parameters[0]?.name.getText() === 'page' &&
                /^page\.(?:locator|getBy\w+)\(/.test(fn.body.getText()) &&
                !/\.(?:click|fill|check|uncheck|press|evaluate)\(/.test(fn.body.getText())
              );
            }),
        )
      )
        return target.getText();
    }
    if (options.explore && (!target || !/^page\s*\./.test(target.getText())))
      return scopedLocator(expr, locals) || editor?.locator(expr) || '';
    return target && /^page\s*\./.test(target.getText()) ? target.getText() : '';
  }

  function readEdit(call: TS.CallExpression, originalLine?: number): Edit {
    const base = (call.expression as TS.PropertyAccessExpression).expression;
    const direct = base.getText() === 'page';
    const field =
      direct && literal(call.arguments[0]) !== undefined
        ? 'page.locator(' + call.arguments[0]!.getText() + ')'
        : locator(base);
    const at = options.runtime && ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name : call;
    const line = originalLine ?? file.getLineAndCharacterOfPosition(at.getStart()).line + 1;
    const toggle = method(call) !== 'fill';
    if (toggle && /(?:['"]radio['"]|type\s*=\s*radio\b)/i.test(field))
      throw new Error('Radio options are not independent checkboxes.');
    if (!field || call.arguments.length !== Number(direct) + Number(!toggle))
      throw new Error('Use page locators or simple locator constants without action options.');
    if (sensitive.test(field + ' ' + base.getText()))
      throw new Error('Cannot generate checks for credential fields.');
    if (toggle) return { line, field, value: String(method(call) === 'check'), toggle };
    const value = call.arguments[direct ? 1 : 0]!;
    const initial = ts.isIdentifier(value) ? locals.get(value.text) : undefined;
    if (sensitive.test(value.getText() + ' ' + initial?.getText()))
      throw new Error('Cannot generate checks with sensitive values.');
    if (literal(value) === undefined && !initial)
      throw new Error('Use literal text or local constants for field values.');
    const text = literal(value) ?? literal(initial);
    return { line, field, value: value.getText(), toggle, ...(text === undefined ? {} : { text }) };
  }

  function setup(end: number) {
    const prefix = file.text.slice(body.getStart() + 1, end);
    if (
      (!options.editLine && /\.(click|fill|press|check|uncheck|selectOption)\s*\(/.test(prefix)) ||
      /\/(create|new|register|signup)\b/i.test(prefix)
    )
      throw new Error('Open an existing editor by URL without earlier form actions.');
    if (options.editLine && sensitive.test(prefix))
      throw new Error('Select a test without sensitive setup before the edit.');
    editor?.setup(lines, end);
    return prefix;
  }

  let offset = 0;
  if (options.editLine) {
    const matches = lines
      .map((s, i) => ({ call: awaited(s), i }))
      .filter(
        ({ call }) =>
          call &&
          ['fill', 'check', 'uncheck'].includes(method(call) ?? '') &&
          file.getLineAndCharacterOfPosition(call.getStart()).line + 1 === options.editLine,
      );
    if (matches.length !== 1) throw new Error('Choose one top-level input with --edit-line.');
    offset = matches[0]!.i;
  }
  for (const [i, line] of lines.entries()) {
    const captured = options.explore && start >= 0 ? capturedCall(line) : undefined;
    if (!captured && ts.isVariableStatement(line) && line.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of line.declarationList.declarations) {
        if (start >= 0 && (!ts.isIdentifier(d.name) || literal(d.initializer) === undefined))
          throw new Error('Only constant text declarations can move before the first edit.');
        if (ts.isIdentifier(d.name) && d.initializer) locals.set(d.name.text, d.initializer);
      }
      if (start >= 0) moved.push(line.getText() + '\n');
      continue;
    }
    if (i < offset) continue;
    const call = captured ?? awaited(line);
    const action = method(call);
    const capturedSave = captured && action !== 'click' ? editor?.save(captured) : undefined;
    if (captured && !capturedSave) break;
    if (start < 0 && call?.expression.getText() === 'test.step') {
      const fn = call.arguments[1];
      if (
        options.cleanup ||
        call.arguments.length !== 2 ||
        literal(call.arguments[0]) === undefined ||
        !fn ||
        !ts.isArrowFunction(fn) ||
        fn.parameters.length ||
        !ts.isBlock(fn.body) ||
        !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        fn.body.statements.some(
          (s) => !awaited(s) || awaited(s)?.expression.getText() === 'test.step',
        )
      )
        throw new Error('Use one simple async edit step without local declarations or cleanup.');
      const inner = pair(fn.body, options, locals, setupCalls);
      return { ...inner, prefix: setup(line.getStart()) + inner.prefix };
    }
    if (options.explore && options.editHelper && call?.expression.getText() === options.editHelper) {
      if (start >= 0 || captured) throw new Error('Select one edit helper before the save.');
      start = i;
      for (const input of splitInputs(ts, call, locals, sensitive, options.dependency, options.runtime)) {
        const stmt = parse(input.text).statements[0]!;
        if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression))
          throw new Error('Invalid helper input.');
        const edit = readEdit(stmt.expression, input.line);
        if (edits.some(e => e.field === edit.field)) throw new Error('Repeated helper input.');
        edits.push(edit);
      }
      continue;
    }
    if (options.editHelper && call && ['fill', 'check', 'uncheck'].includes(action ?? ''))
      throw new Error('Choose a helper without other edits.');
    if (call && (action === 'fill' || action === 'check' || action === 'uncheck')) {
      if (start < 0) start = i;
      const edit = readEdit(call);
      if (edits.some((e) => e.field === edit.field))
        throw new Error('Select two different fields; repeated edits are ambiguous.');
      edits.push(edit);
      continue;
    }
    const next = awaited(lines[i + 1]);
    if (
      call &&
      (action === 'click' || action === 'clear') &&
      !call.arguments.length &&
      next &&
      method(next) === 'fill' &&
      (call.expression as TS.PropertyAccessExpression).expression.getText() ===
        (next.expression as TS.PropertyAccessExpression).expression.getText()
    ) {
      if (start < 0) start = i;
      continue;
    }
    if (start < 0) continue;
    if (!call) break;
    if (next && method(next) === 'click' && ts.isPropertyAccessExpression(next.expression)) {
      const button = next.expression.expression;
      if (
        ts.isIdentifier(button) &&
        /^await expect\(\w+\)\.(?:not\.toBeDisabled|toBeEnabled)\(\);?$/.test(line.getText()) &&
        line.getText().startsWith('await expect(' + button.text + ')')
      )
        continue;
    }
    const helper =
      ts.isIdentifier(call.expression) &&
      (options.save
        ? call.expression.text === options.save
        : /^(?:trigger|waitFor)AutoSave$/i.test(call.expression.text)) &&
      call.arguments[0]?.getText() === 'page' &&
      call.arguments.length === 1;
    const save = capturedSave ?? (!helper && action !== 'click' ? editor?.save(call) : undefined);
    if (helper || save || action === 'click') {
      let click = save ?? line.getText();
      if (!helper && !save) {
        const base = (call.expression as TS.PropertyAccessExpression).expression;
        const direct = base.getText() === 'page';
        const label = direct ? literal(call.arguments[0]) : locator(base);
        if (!label || call.arguments.length !== Number(direct)) break;
        if (role(call, 'combobox') && role(next, 'option')) {
          skipped = true;
          continue;
        }
        if (role(call, 'option') && role(awaited(lines[i - 1]), 'combobox')) continue;
        if (role(call, 'option') || role(call, 'combobox')) break;
        const target = options.explore && !direct ? actionTarget(base, locals) : undefined;
        if (
          target &&
          method(target) === 'getByRole' &&
          ['option', 'combobox'].includes(literal(target.arguments[0]) ?? '')
        )
          break;
        const control =
          options.explore && !direct
            ? (label.startsWith('spObject(page).') && !target?.arguments.length
              ? label.split('.').at(-1)!
              : (target?.arguments.map((a) => a.getText()).join(' ') ?? ''))
            : label;
        if (
          !(options.save
            ? control.includes(options.save)
            : /save|update|apply|submit/i.test(control) ||
              /^save(?:Btn|Button)$/i.test(base.getText()))
        ) {
          const config = role(call, 'button')?.arguments[1];
          if (
            !reveal &&
            config &&
            ts.isObjectLiteralExpression(config) &&
            config.properties.some(
              (p) =>
                ts.isPropertyAssignment(p) &&
                p.name.getText() === 'name' &&
                /^advanced( options| settings)?$/i.test(literal(p.initializer) ?? ''),
            )
          ) {
            reveal = line.getText();
            continue;
          }
          break;
        }
        if (label.startsWith('spObject(page).') && /delete|remove|discard|cancel|create|publish/i.test(control)) break;
        if (!direct) click = 'await ' + label + '.click();';
      }
      if (edits.length < 2) break;
      if (options.explore && options.save && /^(?:.*\.)?(?:delete|remove|create|destroy|register|publish)(?:[A-Z_]|$)/.test(options.save)) break;
      if (!helper && /['"](?:create|register|sign up|log in|delete|remove)\b/i.test(click))
        throw new Error('Choose an update action for an existing record.');
      const cleanup = lines
        .slice(i + 1)
        .filter((s) => options.cleanup && awaited(s)?.expression.getText() === options.cleanup);
      if (options.cleanup && cleanup.length !== 1)
        throw new Error('Expected one matching cleanup call.');
      const prefix = setup(lines[start]!.getStart()) + moved.join('\n');
      for (const arg of awaited(cleanup[0])?.arguments ?? []) {
        if (literal(arg) !== undefined) continue;
        if (
          !ts.isIdentifier(arg) ||
          (!locals.has(arg.text) && arg.text !== 'page' && arg.text !== 'request')
        )
          throw new Error(
            'Cleanup arguments must be literals, page, request or earlier constants.',
          );
      }
      return {
        editor: setupCalls,
        edits,
        tail: lines.slice(i + 1, cleanup.length && cleanup[0] === lines.at(-1) ? -1 : undefined),
        click,
        prefix,
        reveal,
        partial: skipped || edits.length > 2,
        cleanup: cleanup[0]?.getText() ?? '',
      };
    }
    break;
  }
  throw new Error(
    'Expected two independent fields and a single save. Check for navigation, dialogs or separate saves.',
  );
}

export type Hint = { editLine: number; save?: string; reopenHelper?: string };

function groups(fn?: TS.Expression) {
  const found: Hint[] = [];
  if (!fn || !ts.isArrowFunction(fn) || !ts.isBlock(fn.body)) return found;
  let start = 0;
  let count = 0;
  const openers: string[] = [];
  for (const stmt of fn.body.statements) {
    const captured = capturedCall(stmt);
    const call = awaited(stmt) ?? captured;
    if (captured && /^(?:open|show)(?:[A-Z_]\w*)?$/.test(captured.expression.getText())
      && !sensitive.test(captured.expression.getText())) openers.push(captured.expression.getText());
    if (call && ['fill', 'check', 'uncheck'].includes(method(call) ?? '')) {
      if (!count)
        start = call.getSourceFile().getLineAndCharacterOfPosition(call.getStart()).line + 1;
      count++;
      continue;
    }
    if (call && count >= 2 && count <= 4) {
      const hint = { editLine: start, ...(openers.length === 1 ? {reopenHelper:openers[0]!} : {}) };
      if (method(call) === 'click' || (ts.isPropertyAccessExpression(call.expression) &&
          /^(?:save|saveChanges|submit|update)$/.test(call.expression.name.text))) found.push(hint);
      else if (
        ts.isIdentifier(call.expression) &&
        /^save[A-Z]\w*$/.test(call.expression.text) &&
        !sensitive.test(call.expression.text)
      )
        found.push({ ...hint, save: call.expression.text });
    }
    count = 0;
  }
  return found;
}

export function titles(source: string) {
  const file = parse(source);
  const entries: {
    title: string;
    line: number;
    hints: Hint[];
    assertion: ReturnType<typeof findReadAssertion>;
  }[] = [];
  function visit(node: TS.Node) {
    if (ts.isCallExpression(node) && node.expression.getText() === 'test') {
      const title = literal(node.arguments[0]);
      if (title)
        entries.push({
          title,
          line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          hints: groups(node.arguments.at(-1)),
          assertion: findReadAssertion(ts, node.arguments.at(-1), sensitive),
        });
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return entries;
}

export interface Probe {
  indices: [number, number];
  cases: { first: number; stale: boolean }[];
  record: boolean;
}

export function generate(
  source: string,
  options: Options,
  warn?: (message: string) => void,
  probe?: Probe,
  inspect?: (lines: number[], hint?: ReadHelper) => void,
) {
  const file = parse(source);
  const tests: TS.CallExpression[] = [];
  const pageSetup: TS.CallExpression[] = [];
  function visit(node: TS.Node) {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText();
      if (/^page\.(route|routeFromHAR|setExtraHTTPHeaders|on|once|addInitScript)$/.test(name))
        pageSetup.push(node);
      if (
        /^(?:it|specify|\w+Test)(?:\.|$)/.test(name) &&
        literal(node.arguments[0]) !== undefined &&
        node.arguments.some((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
      )
        throw new Error('Mixed test functions are unsupported.');
      if (name === 'test') tests.push(node);
      else if (
        name.startsWith('test.') &&
        !(options.explore && name === 'test.describe.serial') &&
        !/^test\.(setTimeout|step|describe|beforeAll|afterAll|beforeEach|afterEach|use|describe\.configure)$/.test(
          name,
        )
      )
        throw new Error('Unsupported test modifier or runner method.');
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  const matches = tests.filter(
    (t) => options.title === undefined || literal(t.arguments[0]) === options.title,
  );
  if (matches.length !== 1)
    throw new Error('Select one test by its exact literal title with --title.');
  const target = matches[0]!;
  for (const setup of pageSetup) {
    if (
      options.explore &&
      tests.some((other) => other !== target && other.pos < setup.pos && setup.end < other.end)
    )
      continue;
    if (options.dom) {
      const owner = file.statements.find(
        (s) => ts.isFunctionDeclaration(s) && s.pos < setup.pos && s.end > setup.end,
      );
      if (owner && ts.isFunctionDeclaration(owner) && owner.name) {
        const key = owner.name.text;
        function referenced(n: TS.Node): boolean {
          if (n === owner || tests.some((t) => t !== target && t === n)) return false;
          return (
            (ts.isIdentifier(n) && n.text === key) ||
            !!ts.forEachChild(n, (c) => referenced(c) || undefined)
          );
        }
        if (!referenced(file)) continue;
      }
    }
    throw new Error('New tabs cannot inherit page-specific setup.');
  }
  const title = literal(target.arguments[0]);
  const fn = target.arguments.at(-1);
  if (
    !title ||
    !fn ||
    !ts.isArrowFunction(fn) ||
    !ts.isBlock(fn.body) ||
    !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
  )
    throw new Error('Expected a literal test title and an async arrow function.');
  if (
    !fn.parameters.some(
      (p) =>
        ts.isObjectBindingPattern(p.name) &&
        p.name.elements.some(
          (e) =>
            e.name.getText() === 'page' && (!e.propertyName || e.propertyName.getText() === 'page' ||
              (options.explore && !!options.pageObject && ts.isIdentifier(e.propertyName))),
        ),
    )
  )
    throw new Error('Expected a page fixture.');
  if (!/\bexpect\b/.test(source)) throw new Error('The spec must provide Playwright expect.');
  if (/^(?:create|register|sign up)\b/i.test(title.trim()))
    throw new Error('Choose an edit test, not a creation flow.');
  if (
    options.explore &&
    (/^(?:should )?(?:publish|new|add|create|register|sign up)\b/i.test(title.trim()) ||
      (/\b(?:publishes|creates|registers)\b/i.test(title) &&
        !(options.editLine && /\bedits?\b/i.test(title))) ||
      /\.goto\([^)]*\.new[A-Z]|['"-](?:submit|create)-new-/.test(fn.body.getText()))
  )
    throw new Error('Choose an existing record, not a new or published item.');
  const fixtures = new Set<string>();
  for (const param of fn.parameters) {
    if (ts.isObjectBindingPattern(param.name))
      for (const element of param.name.elements) fixtures.add(element.name.getText());
  }
  const setupCalls: EditorPlan = { count: 0, fixtures };
  if (options.editHelper) {
    if (fixtures.has(options.editHelper.split('.')[0]!)) throw new Error('Cannot split a fixture helper.');
    let count = 0;
    function visitCall(node: TS.Node) {
      if (ts.isCallExpression(node) && node.expression.getText() === options.editHelper) count++;
      ts.forEachChild(node, visitCall);
    }
    visitCall(fn.body);
    if (count !== 1) throw new Error('Call the selected edit helper exactly once.');
  }
  const plan = pair(fn.body, options, undefined, setupCalls);
  if (options.editHelper)
    warn?.('Field lines refer to the selected helper. Verify the inputs and save before running.');
  const extraImport = options.pageObject ? factoryImport(ts, fn, options.pageObject) : '';
  if (options.pageObject && !setupCalls.object)
    throw new Error('The selected fixture must supply a field or save action.');
  if (setupCalls.object) {
    if (/\bsp(?:Factory|Object|Objects)\b/.test(source))
      throw new Error('Test variables conflict with the page object binding.');
    warn?.('Verify that each tab can reopen this editor and that its constructor never writes.');
  }
  if (options.reopenHelper && setupCalls.count !== 1)
    throw new Error('Expected one awaited reopen helper for this editor before the inputs.');
  if (options.editLine)
    warn?.(
      'Each probe repeats every setup step before the selected input, including earlier submissions.',
    );
  if (options.reopenHelper) {
    warn?.('New tabs repeat the selected helper. Verify it only opens the same record.');
  }
  const hint = !options.reader && (inspect || !options.explore)
    ? inferReader(ts, fn, plan.prefix, plan.edits, plan.tail, sensitive)
    : undefined;
  inspect?.(plan.edits.map((edit) => edit.line), hint);
  if (!options.explore && options.inferRead) {
    if (!hint) throw new Error('No reusable read assertion. Supply --read-helper and --read-fields.');
    options = { ...options, reader: hint };
  }
  if (options.reader) {
    validateReader(ts, options.reader, fn, plan.prefix, plan.edits.length);
    if (!options.explore) {
      warn?.('Storage checks use your read helper. Verify it is read-only and returns fresh data.');
      warn?.(describeTiming(options.readTiming ?? defaultReadTiming));
      probe = {
        indices: [0, 1],
        cases: [0, 1].flatMap(first => [false, true].map(stale => ({ first, stale }))),
        record: false,
      };
    }
    if (!options.reader.id) warn?.('Verify the read helper selects the same record or supply --read-id.');
  } else if (!options.explore && hint) {
    warn?.('Editor checks only. Review the suggested mapping with explore before using --infer-read.');
  }
  plan.edits = probe ? probe.indices.map((index) => plan.edits[index]!) : plan.edits.slice(0, 2);
  if (
    /\bsp(?:Checks|Reveal|Original|URL|Fields|Save|Changes|Fill|Read|Open|Visit|Fresh|First|Overlap)\b/.test(
      plan.prefix,
    )
  )
    throw new Error('Test variables conflict with generated names.');
  if ((probe || options.explore) && /\bsp(?:Initial|Inspect)\b/.test(plan.prefix))
    throw new Error('Test variables conflict with generated names.');
  const header = source
    .slice(target.getStart(), fn.body.getStart())
    .replace(
      target.arguments[0]!.getText(),
      () =>
        JSON.stringify('Independent edits from ' + title) +
        ' + " [" + spFirst + (spOverlap ? " stale]" : " serial]")',
    );
  if (options.reopen && !/^(?:edit|open|show)(?: |$)/i.test(options.reopen))
    throw new Error('Reopening requires an Edit, Open or Show button that never saves data.');
  function checkSetup(name: string, node: TS.Node) {
    if (
      plan.prefix.includes(name + '(') &&
      /getByRole\(['"]button['"],\s*\{\s*name:\s*['"](?:Continue|Next)['"]/.test(node.getText())
    )
      throw new Error('Setup navigates to another step. Replaying it could change saved data.');
  }
  for (const stmt of file.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) checkSetup(stmt.name.text, stmt);
    if (!ts.isVariableStatement(stmt)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(d.name) &&
        d.initializer &&
        (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
      )
        checkSetup(d.name.text, d.initializer);
    }
  }
  if (
    !options.reopen &&
    !options.reopenHelper &&
    /page\.reload\(\)\s*;?\s*await page\.getByRole\(['"]button['"]/.test(fn.body.getText())
  )
    throw new Error('This editor needs a button after reload. Use --reopen with its exact name.');
  const replacement = render(header, plan, options, probe);
  const changes: { node: TS.Node; text: string }[] = [];
  // A serial suite would skip the reverse order after a failure.
  if (probe && !probe.record && probe.cases.length > 1) {
    for (let node: TS.Node | undefined = target.parent; node; node = node.parent) {
      if (ts.isCallExpression(node) && node.expression.getText() === 'test.describe.serial')
        changes.push({ node: node.expression, text: 'test.describe' });
    }
  }
  for (const t of tests) {
    if (
      !ts.isExpressionStatement(t.parent) ||
      !(ts.isBlock(t.parent.parent) || ts.isSourceFile(t.parent.parent))
    )
      throw new Error('Unsupported test nesting.');
    changes.push({ node: t.parent, text: t === target ? replacement : '' });
  }
  let output = source;
  for (const { node, text } of changes.sort((a, b) => b.node.getStart() - a.node.getStart()))
    output = output.slice(0, node.getStart()) + text + output.slice(node.end);
  output = extraImport + output;
  parse(output);
  const note = probe
    ? 'Only the selected pair is exercised. Other changes are omitted.'
    : options.explore
      ? 'Each probe isolates one pair. Other edits and option selections are omitted.'
      : 'Only the first two fields are exercised. Other changes are omitted.';
  if (options.runtimeTrimmed) plan.partial = true;
  if (plan.partial) warn?.(note);
  return (
    '// Generated by Stateprint. Review setup, cleanup and saved values before running.\n' +
    (plan.partial ? '// ' + note + '\n' : '') +
    output
  );
}

function render(
  header: string,
  plan: Pair,
  { reopen, ready, reader, readTiming, runtime }: Options,
  probe?: Probe,
) {
  const readiness = ready
    ? 'await page.locator(' + JSON.stringify(ready) + ').waitFor({ state: "visible" });'
    : '';
  const loop = probe
    ? `${probe.record ? 'if (process.env.STATEPRINT_RESULT) ' : ''}for (const { first: spFirst, stale: spOverlap } of ${JSON.stringify(probe.cases)}) {`
    : 'for (const spFirst of [0, 1]) {\n  for (const spOverlap of [false, true]) {';
  const { object, reopen: repeat } = plan.editor;
  const binding = object ? `
      const spObjects = new WeakMap([[spOriginal, ${object.name}]]);
      const spObject = (page = spOriginal) => {
        const instance = spObjects.get(page);
        if (!instance) throw new Error('Missing editor for this tab');
        return instance;
      };` : '';
  const fields = '[' + plan.edits.map((e) => e.field).join(', ') + ']';
  const access = object ? `{
        const locators = ${fields};
        if (locators.some(field => field.page() !== page))
          throw new Error('The page object returned a locator from another tab');
        return locators;
      }` : fields;
  const common = `${loop}
    ${header}{${plan.prefix}
      const spOriginal = page;
      ${runtime ? '' : 'const spURL = page.url();'}${binding}
      const spReveal = async (page = spOriginal) => { ${plan.reveal} ${readiness} };
      await spReveal();
      const spFields = (page = spOriginal) => ${access};${runtime ? '\n      await Promise.all(spFields().map(field => field.waitFor({ state: "visible" })));\n      const spURL = page.url();' : ''}
      const spSave = async (page = spOriginal) => { ${plan.click} };
      const spChanges = [${plan.edits.map((e) => e.value).join(', ')}];
      const spChecks = [${plan.edits.map((e) => e.toggle).join(', ')}];
      const spFill = async (tab = page, index = 0) => {
        const field = spFields(tab)[index];
        const value = spChanges[index];
        if (!field) throw new Error('Expected an editable field');
        if (spChecks[index]) await field.setChecked(Boolean(value));
        else if (typeof value === 'string') await field.fill(value);
        else throw new Error('Expected text or a checkbox state');
      };
      const spRead = async (tab = page) =>
        Promise.all(spFields(tab).map(async (field, i) => {
          if (!spChecks[i]) return field.inputValue();
          if (await field.evaluate(el => {
            const input = el instanceof HTMLLabelElement ? el.control : el;
            return input?.matches('input[type=radio], [role=radio]');
          }))
            throw new Error('Expected an independent checkbox, not a radio option');
          return field.isChecked();
        }));
      const spVisit = async (tab = page) => {
        try {
          await tab.goto(spURL);${object ? '\n          spObjects.set(tab, ' + object.create + ');' : ''}${repeat ? '\n          ' + repeat : ''}${reopen ? '\n          await tab.getByRole("button", { name: ' + JSON.stringify(reopen) + ', exact: true }).click();' : ''}
          await spReveal(tab);
          return tab;
        } catch (error) {
          await tab.close();
          throw error;
        }
      };
      const spOpen = async () => spVisit(await page.context().newPage());
`;
  if (probe) return common + exploreBody(plan, probe, !!ready, reader, readTiming);
  return (
    common +
    `      const spFresh = async (index = 0, first = false, expected = spChanges.map((v, i) => spChecks[i] ? Boolean(v) : String(v))) => {
        const initial = await spOpen();
        let tab = initial;
        let refreshAt = Date.now() + 1500;
        let refreshAfter = 2000;
        let finished = false;
        let loading = false;
        let visit = Promise.resolve();
        let failure = '';
        const missing = 'Save not observed. Check editor re-entry, conflicts or delayed persistence.';
        let result = missing;
        try {
          await expect.poll(async () => {
            if (failure) throw new Error(failure);
            const samples = [];
            const tabs = loading || tab === initial ? [initial] : [initial, tab];
            for (const current of tabs) {
              if (current.isClosed()) continue;
              const counts = await Promise.all(spFields(current).map(field => field.count()));
              if (counts.some(count => count === 0 || (current !== tab && count !== 1))) continue;
              const pair = await spRead(current);
              if (pair.every((v, i) => v === expected[i])) return 'saved';
              samples.push(pair);
              if (current === tab && !refreshAt) refreshAt = Date.now() + refreshAfter;
            }
            if (samples.length) {
              result = !samples.some(pair => pair[index] === spChanges[index]) ? missing
                : first ? 'First save changed other fields' : 'Both independent edits should persist';
            }
            if (!finished && !loading && refreshAt && Date.now() >= refreshAt) {
              refreshAt = 0;
              if (tab !== initial) {
                await tab.close();
                refreshAfter *= 2;
              }
              tab = await page.context().newPage();
              if (finished) await tab.close();
              else {
                loading = true;
                visit = spVisit(tab).then(() => {
                  loading = false;
                }, error => {
                  failure = 'Could not reopen the editor to verify the save: ' + String(error);
                });
              }
            }
            return result;
          }, {
            intervals: [100, 250],
            message: 'Check saved values in a fresh editor. Verify re-entry and loading.',
          }).toBe('saved');
        } finally {
          finished = true;
          await initial.close();
          if (tab !== initial) await tab.close();
          await visit;
        }
      };
      try {
        const before = await spRead();
        const last = 1 - spFirst;
        const saved = before.map((value, i) => i === spFirst ? (spChanges[i] ?? value) : value);
        ${
          ready
            ? ''
            : `if ([before, saved, spChanges].some(pair => pair.every(v => v === '' || v === false)))
          throw new Error('An empty form can match this state before loading. Supply --ready with a visible loaded-state selector.');`
        }
        for (const i of [0, 1]) expect(before[i] !== spChanges[i], 'Use a fresh record with different initial values for every test').toBe(true);
        const early = spOverlap ? await spOpen() : undefined;
        if (early) await expect.poll(async () => (await spRead(early)).every((v, i) => v === before[i])).toBe(true);
        await page.bringToFront();
        await spFill(page, spFirst);
        await spSave();
        await spFresh(spFirst, true, saved);
        const second = early ?? await spOpen();
        await second.bringToFront();
        if (!early) await expect.poll(async () => (await spRead(second)).every((v, i) => v === saved[i])).toBe(true);
        const loaded = early ? before : saved;
        expect((await spRead(second)).every((v, i) => v === loaded[i]), 'Editor refreshed before the second edit').toBe(true);
        await spFill(second, last);
        expect((await spRead(second))[spFirst] === loaded[spFirst], 'Other field changed before save').toBe(true);
        await spSave(second);
        await spFresh(last);
      } finally {
        ${plan.cleanup}
      }
    });
  }
}`
  );
}

function exploreBody(
  plan: Pair,
  probe: Probe,
  ready: boolean,
  reader?: ReadHelper,
  timing = reader ? defaultReadTiming : editorTiming,
) {
  const finalDelay = 'finalConfirmAfterMs' in timing && timing.finalConfirmAfterMs !== timing.confirmAfterMs
    ? `\n          finalConfirmAfterMs: ${timing.finalConfirmAfterMs},`
    : '';
  let read = `async () => {
            const tab = await spOpen();
            try { return await spInspect(tab); }
            finally { await tab.close(); }
          }`;
  if (reader) {
    const fields = probe.indices.map((index) => reader.fields[index]);
    const checks = plan.edits.map((edit) => edit.toggle);
    const identity = reader.id
      ? `\n            id: { path: ${JSON.stringify(reader.id.path)}, value: ${reader.id.expected} },`
      : '';
    read = `spReader(() => ${reader.helper}(${reader.args.join(', ')}), {
            fields: ${JSON.stringify(fields)},
            checkboxes: ${JSON.stringify(checks)},${identity}
          })`;
  }
  const marker = (text: string) =>
    probe.record
      ? `test.info().annotations.push({type: 'stateprint', description: '${text}'});`
      : '';
  return `      try {
        if (spChanges[0] === undefined || spChanges[1] === undefined)
          throw new Error('Expected two target values');
        const { stateprint${reader ? ', storedPairReader: spReader' : ''} } = await import('stateprint');
        if (!stateprint.concurrentEdit) throw new Error('Missing stateprint.concurrentEdit');${reader ? "\n        if (typeof spReader !== 'function') throw new Error('Missing stateprint.storedPairReader');" : ''}
        let spInitial = true;
        const spInspect = async (tab = page) => {
          let values = await spRead(tab);
          ${
            ready
              ? ''
              : `if (values.every(v => v === '' || v === false)) {
            await expect.poll(async () => {
              values = await spRead(tab);
              return !values.every(v => v === '' || v === false);
            }, { timeout: 1500, message: 'Use --ready for an empty form' }).toBe(true);
          }`
          }
          if (values[0] === undefined || values[1] === undefined) throw new Error('Expected two field values');
          return { field1: values[0], field2: values[1] };
        };
        await stateprint.concurrentEdit({
          scenario: spOverlap
            ? (spFirst ? 'stale:second' : 'stale:first')
            : (spFirst ? 'serial:second' : 'serial:first'),
          open: async () => {
            if (!spInitial) return spOpen();
            spInitial = false;
            return spOriginal;
          },
          inspect: spInspect,
          read: ${read},
          first: { field: 'field1', value: spChanges[0], fill: (tab = page) => spFill(tab, 0), save: spSave },
          second: { field: 'field2', value: spChanges[1], fill: (tab = page) => spFill(tab, 1), save: spSave },
          close: async (tab = page) => { if (tab !== spOriginal) await tab.close(); },
          timeoutMs: ${timing.timeoutMs},
          confirmAfterMs: ${timing.confirmAfterMs},${finalDelay}
        });
        ${marker('preserved')}
      }${
        probe.record
          ? ` catch (error) {
        const { ConcurrentEditError } = await import('stateprint');
        if (typeof ConcurrentEditError !== 'function' || !(error instanceof ConcurrentEditError) ||
            error.code !== 'OVERWRITTEN' || error.fields[0] !== (spFirst ? 'field2' : 'field1')) throw error;
        if (error.confirmed !== true) throw new Error('UNCONFIRMED_OVERWRITE');
        ${marker('overwritten')}
      }`
          : ''
      } finally {
        ${plan.cleanup}
      }
    });
}`;
}
