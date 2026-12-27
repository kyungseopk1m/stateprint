import type TS from 'typescript';

function compiler(): typeof TS {
  // TypeScript 7 no longer exports the JavaScript compiler API.
  for (const id of ['typescript', 'typescript5']) {
    try {
      if (require(id + '/package.json').name !== 'typescript') continue;
      const api = require(id);
      if (typeof api.createSourceFile === 'function' && typeof api.isStringLiteralLike === 'function')
        return api;
    } catch {
      // The alias allows projects to keep their own TypeScript version.
    }
  }
  throw new Error('Install the CLI compiler with npm install -D typescript5@npm:typescript@5.9.3');
}
const ts = compiler();

type Options = { title?: string; save?: string; cleanup?: string };
type Pair = { fields: string[]; values: string[]; click: string; prefix: string; cleanup: string };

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

function method(call?: TS.CallExpression) {
  if (call && ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
}

function literal(node?: TS.Node) {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

const sensitive = /password|secret|token|passcode|credential|api[\s_-]?key|\b(?:pwd|pass|pin)\b/i;

function pair(body: TS.Block, options: Options): Pair {
  const lines = body.statements;
  const locals = new Map<string, TS.Expression>();
  const results: Pair[] = [];
  function locator(expr: TS.Expression): string {
    const target = ts.isIdentifier(expr) ? locals.get(expr.text) : expr;
    if (!target || !/^page\s*\./.test(target.getText())) return '';
    return target.getText();
  }
  for (const [i, line] of lines.entries()) {
    if (ts.isVariableStatement(line) && line.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of line.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) locals.set(d.name.text, d.initializer);
    }
    const click = awaited(line);
    if (!click || !ts.isPropertyAccessExpression(click.expression) || method(click) !== 'click')
      continue;
    const button = click.expression.expression;
    const label = button.getText();
    if (!label.startsWith('page.') && label !== 'page') continue;
    const selector = label === 'page' ? literal(click.arguments[0]) : label;
    if (click.arguments.length !== (label === 'page' ? 1 : 0)) continue;
    if (
      !selector ||
      (options.save
        ? !selector.includes(options.save)
        : !/save|update|apply|submit/i.test(selector))
    )
      continue;
    const fills = [awaited(lines[i - 2]), awaited(lines[i - 1])];
    if (fills.some((c) => method(c) !== 'fill') || method(awaited(lines[i - 3])) === 'fill')
      continue;
    const fields: string[] = [],
      values: string[] = [];
    for (const call of fills) {
      if (!call || !ts.isPropertyAccessExpression(call.expression)) break;
      const base = call.expression.expression;
      const direct = base.getText() === 'page';
      const field =
        direct && literal(call.arguments[0]) !== undefined
          ? 'page.locator(' + call.arguments[0]!.getText() + ')'
          : locator(base);
      const value = call.arguments[direct ? 1 : 0];
      if (!field || !value || call.arguments.length !== (direct ? 2 : 1)) break;
      const initial = ts.isIdentifier(value) ? locals.get(value.text)?.getText() : '';
      if (sensitive.test(value.getText() + ' ' + initial)) break;
      if (literal(value) === undefined && !(ts.isIdentifier(value) && locals.has(value.text)))
        break;
      if (sensitive.test(field + ' ' + base.getText())) break;
      fields.push(field);
      values.push(value.getText());
    }
    if (fields.length !== 2 || fields[0] === fields[1]) continue;
    const cleanup = lines
      .slice(i + 1)
      .filter((s) => options.cleanup && awaited(s)?.expression.getText() === options.cleanup);
    if (options.cleanup && cleanup.length !== 1)
      throw new Error('Expected one matching cleanup call.');
    const prefix = body.getSourceFile().text.slice(body.getStart() + 1, lines[i - 2]!.getStart());
    if (
      /\.(click|fill|press|check|selectOption)\s*\(/.test(prefix) ||
      /\/(create|new|register|signup)\b/i.test(prefix)
    )
      throw new Error('Open an existing editor by URL without earlier form actions.');
    if (cleanup.length) {
      const args = awaited(cleanup[0])!.arguments;
      for (const arg of args) {
        if (literal(arg) !== undefined) continue;
        if (
          !ts.isIdentifier(arg) ||
          (!locals.has(arg.text) && arg.text !== 'page' && arg.text !== 'request')
        )
          throw new Error(
            'Cleanup arguments must be literals, page, request or earlier constants.',
          );
      }
    }
    results.push({
      fields,
      values,
      click: line.getText(),
      prefix,
      cleanup: cleanup[0]?.getText() ?? '',
    });
  }
  if (results.length !== 1)
    throw new Error('Expected one pair of consecutive text fills followed by a save click.');
  return results[0]!;
}

export function generate(source: string, options: Options) {
  const file = parse(source);
  const tests: TS.CallExpression[] = [];
  function visit(node: TS.Node) {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText();
      if (/^page\.(route|routeFromHAR|setExtraHTTPHeaders|on|once|addInitScript)$/.test(name))
        throw new Error('New tabs cannot inherit page-specific setup.');
      if (
        /^(?:it|specify|\w+Test)(?:\.|$)/.test(name) &&
        literal(node.arguments[0]) !== undefined &&
        node.arguments.some((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
      )
        throw new Error('Mixed test functions are unsupported.');
      if (name === 'test') tests.push(node);
      else if (
        name.startsWith('test.') &&
        !/^test\.(describe|beforeAll|afterAll|beforeEach|afterEach|use|describe\.configure)$/.test(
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
        p.name.elements.some((e) => e.name.getText() === 'page'),
    )
  )
    throw new Error('Expected a page fixture.');
  if (!/\bexpect\b/.test(source)) throw new Error('The spec must provide Playwright expect.');
  const plan = pair(fn.body, options);
  if (
    /\bsp(?:Original|URL|Fields|Save|Changes|Fill|Read|Open|Fresh|First|Overlap)\b/.test(
      plan.prefix,
    )
  )
    throw new Error('Test variables conflict with generated names.');
  const header = source
    .slice(target.getStart(), fn.body.getStart())
    .replace(
      target.arguments[0]!.getText(),
      () =>
        JSON.stringify('Independent edits from ' + title) +
        ' + " [" + spFirst + (spOverlap ? " stale]" : " serial]")',
    );
  const replacement = render(header, plan);
  let output = source;
  for (const t of tests.reverse()) {
    if (
      !ts.isExpressionStatement(t.parent) ||
      !(ts.isBlock(t.parent.parent) || ts.isSourceFile(t.parent.parent))
    )
      throw new Error('Unsupported test nesting.');
    output =
      output.slice(0, t.parent.getStart()) +
      (t === target ? replacement : '') +
      output.slice(t.parent.end);
  }
  parse(output);
  return (
    '// Generated by Stateprint. Review setup, cleanup and saved values before running.\n' + output
  );
}

function render(header: string, plan: Pair) {
  return `for (const spFirst of [0, 1]) {
  for (const spOverlap of [false, true]) {
    ${header}{${plan.prefix}
      const spOriginal = page;
      const spURL = page.url();
      const spFields = (page = spOriginal) => [${plan.fields.join(', ')}];
      const spSave = async (page = spOriginal) => { ${plan.click} };
      const spChanges = [${plan.values.join(', ')}];
      const spFill = async (tab = page, index = 0) => {
        const field = spFields(tab)[index];
        const value = spChanges[index];
        if (!field || typeof value !== 'string') throw new Error('Expected a text field and a string');
        await field.fill(value);
      };
      const spRead = async (tab = page) =>
        Promise.all(spFields(tab).map(field => field.inputValue()));
      const spOpen = async () => {
        const tab = await page.context().newPage();
        await tab.goto(spURL);
        return tab;
      };
      const spFresh = async (index = 0) => {
        let values = spChanges.slice();
        await expect.poll(async () => {
          const tab = await spOpen();
          try {
            values = await spRead(tab);
            return values[index] === spChanges[index];
          } finally {
            await tab.close();
          }
        }, { message: 'Save not observed. Check for conflicts or delayed persistence.' }).toBe(true);
        return values;
      };
      try {
        const before = await spRead();
        const last = 1 - spFirst;
        for (const i of [0, 1]) expect(before[i] !== spChanges[i], 'Use a fresh record with different initial values for every test').toBe(true);
        const early = spOverlap ? await spOpen() : undefined;
        if (early) await expect.poll(async () => (await spRead(early)).every((v, i) => v === before[i])).toBe(true);
        await page.bringToFront();
        await spFill(page, spFirst);
        await spSave();
        const saved = before.map((value, i) => i === spFirst ? spChanges[i] : value);
        expect((await spFresh(spFirst)).every((v, i) => v === saved[i]), 'First save changed other fields').toBe(true);
        const second = early ?? await spOpen();
        await second.bringToFront();
        if (!early) await expect.poll(async () => (await spRead(second)).every((v, i) => v === saved[i])).toBe(true);
        const loaded = early ? before : saved;
        expect((await spRead(second)).every((v, i) => v === loaded[i]), 'Editor refreshed before the second edit').toBe(true);
        await spFill(second, last);
        expect((await spRead(second))[spFirst] === loaded[spFirst], 'Other field changed before save').toBe(true);
        await spSave(second);
        const end = await spFresh(last);
        expect(end[spFirst] === spChanges[spFirst], 'Both independent edits should persist').toBe(true);
      } finally {
        ${plan.cleanup}
      }
    });
  }
}`;
}
