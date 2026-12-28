import { readName, readSites, type ReadSite } from './read-site.js';
import type TS from 'typescript';
import { readOptions, validateReader, type ReadHelper } from './read-helper.js';

type Input = { value: string; toggle: boolean; text?: string; field: string };

export type ReadAssertion = ReadSite & { args?: string[]; fields?: string[] };

// Only follow one read through straight-line assertions after the selected save.
// Never evaluate an expression or combine evidence from different calls.
export function inferReader(
  ts: typeof TS,
  fn: TS.ArrowFunction,
  prefix: string,
  inputs: Input[],
  tail: readonly TS.Statement[],
  sensitive: RegExp,
  report?: (assertion: ReadAssertion) => void,
): ReadHelper | undefined {
  if ((!report && inputs.length > 4) || !tail.length) return;
  const fields = new Map<string, string>();
  const aliases = new Map<string, string>();
  let read: TS.CallExpression | undefined;
  let id: string | undefined;

  function unwrap(e: TS.Expression): TS.Expression {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))
      e = e.expression;
    return e;
  }

  function path(e: TS.Expression): string | undefined {
    if (ts.isIdentifier(e)) return e.text;
    if (ts.isPropertyAccessExpression(e) && !e.questionDotToken) {
      const base = path(e.expression);
      if (base) return base + '.' + e.name.text;
    }
  }

  function result(expr: TS.Expression, awaited = false): string | undefined {
    const e = unwrap(expr);
    if (ts.isAwaitExpression(e)) return result(e.expression, true);
    if (ts.isIdentifier(e)) return aliases.get(e.text);
    if (ts.isPropertyAccessExpression(e) && (report || !e.questionDotToken)) {
      const base = result(e.expression);
      if (base !== undefined) return base ? base + '.' + e.name.text : e.name.text;
    }
    if (ts.isElementAccessExpression(e) && !e.questionDotToken) {
      const base = result(e.expression);
      const key = e.argumentExpression;
      if (base === undefined) return;
      if (ts.isStringLiteral(key) && /^[a-zA-Z_$][\w$]*$/.test(key.text))
        return base ? base + '.' + key.text : key.text;
      if (report && ts.isNumericLiteral(key)) return base + '[' + key.text + ']';
    }
    if (!awaited || !ts.isCallExpression(e) || e.questionDotToken) return;
    if (
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.name.text === 'json' &&
      !e.expression.questionDotToken &&
      !e.arguments.length
    )
      return result(e.expression.expression) === '' ? '' : undefined;
    if (read) return;
    read = e;
    return '';
  }

  function match(field: string, value: TS.Expression): boolean {
    const v = unwrap(value);
    if (ts.isObjectLiteralExpression(v)) {
      const keys = new Set<string>();
      for (const prop of v.properties) {
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return false;
        if (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) return false;
        const key = prop.name.text;
        if (!/^[\w$]+$/.test(key) || keys.has(key)) return false;
        keys.add(key);
        if (
          !match(
            field ? field + '.' + key : key,
            ts.isPropertyAssignment(prop) ? prop.initializer : prop.name,
          )
        )
          return false;
      }
      return true;
    }
    if (!field || fields.has(field)) return false;
    if (/(^|\.)id$/.test(field)) {
      const expected = path(v);
      if (id || !expected || aliases.has(expected.split('.')[0]!)) return false;
      id = field + '=' + expected;
    }
    if (ts.isStringLiteralLike(v)) fields.set(field, 'text:' + v.text);
    else if (v.kind === ts.SyntaxKind.TrueKeyword || v.kind === ts.SyntaxKind.FalseKeyword)
      fields.set(field, 'bool:' + v.getText());
    else if (path(v)) fields.set(field, 'ref:' + path(v));
    else if (ts.isNumericLiteral(v)) fields.set(field, 'number:' + v.text);
    else return false;
    return true;
  }

  for (const stmt of tail) {
    if (ts.isVariableStatement(stmt)) {
      const list = stmt.declarationList;
      if (!(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return;
      const d = list.declarations[0]!;
      if (!ts.isIdentifier(d.name) || !d.initializer) return;
      const base = result(d.initializer);
      if (base === undefined || aliases.has(d.name.text)) return;
      aliases.set(d.name.text, base);
      continue;
    }
    if (!ts.isExpressionStatement(stmt)) return;
    const outer = stmt.expression;
    const check = ts.isAwaitExpression(outer) ? outer.expression : outer;
    if (
      !ts.isCallExpression(check) ||
      check.questionDotToken ||
      check.arguments.length !== 1 ||
      !ts.isPropertyAccessExpression(check.expression) ||
      check.expression.questionDotToken
    )
      return;
    const expect = check.expression.expression;
    if (!ts.isCallExpression(expect) || expect.questionDotToken || expect.arguments.length !== 1)
      return;
    const actual = expect.arguments[0]!;
    const matcher = check.expression.name.text;
    const expected = check.arguments[0]!;
    // Only skip a literal status wait. Other intervening calls can change the record.
    if (
      matcher === 'toHaveText' &&
      ts.isAwaitExpression(outer) &&
      ts.isStringLiteralLike(expected) &&
      path(expect.expression) === 'expect' &&
      ts.isCallExpression(actual) &&
      path(actual.expression) === 'page.getByRole' &&
      actual.arguments.length === 1 &&
      ts.isStringLiteralLike(actual.arguments[0]!) &&
      actual.arguments[0]!.text === 'status'
    )
      continue;
    if (!['toEqual', 'toStrictEqual', 'toMatchObject', 'toBe'].includes(matcher)) return;
    let field: string | undefined;
    if (path(expect.expression) === 'expect') field = result(actual);
    else if (
      path(expect.expression) === 'expect.poll' &&
      ts.isAwaitExpression(outer) &&
      ts.isArrowFunction(actual) &&
      !actual.parameters.length &&
      !ts.isBlock(actual.body)
    )
      field = result(actual.body, true);
    if (field === undefined) return;
    if (matcher === 'toBe' && ts.isObjectLiteralExpression(unwrap(expected))) return;
    if (!match(field, expected)) return;
  }
  if (!read) return;
  const helper = path(read.expression);
  if (!helper || sensitive.test(helper) || (!report && /^(?:page|request|context)\./.test(helper)))
    return;
  if (aliases.has(helper.split('.')[0]!)) return;
  // A noun can also name a small file-local wrapper around request.get.
  if (!(report && helper.endsWith('.saved')) && !readName(helper)) {
    const declaration = fn
      .getSourceFile()
      .statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === helper);
    if (
      /^(?:.*(?:Or|And)[A-Z]|(?:save|create|update|remove|delete|set|post|put|patch))/.test(
        helper,
      ) ||
      !declaration ||
      !ts.isFunctionDeclaration(declaration) ||
      !declaration.body ||
      declaration.body.statements.length !== 1 ||
      !/^return\s+(?:\w+\(\s*)?await\s+(?:page\.)?request\.get\(/.test(
        declaration.body.statements[0]!.getText(),
      )
    )
      return;
  }
  const paths: string[] = [];
  const values = new Set<string>();
  for (const input of inputs) {
    const value = input.toggle
      ? 'bool:' + input.value
      : input.text !== undefined
        ? 'text:' + input.text
        : 'ref:' + input.value;
    if (values.has(value)) break;
    values.add(value);
    const matches = [...fields].filter(([, v]) =>
      input.toggle
        ? v === 'bool:' + input.value
        : v === 'ref:' + input.value ||
          (input.text !== undefined &&
            (v === 'text:' + input.text || v === 'number:' + input.text)),
    );
    if (matches.length !== 1) break;
    const [field, expected] = matches[0]!;
    // A success flag or response version often equals an unrelated input.
    // Require the locator to name the field for low-information values.
    if (
      input.toggle ||
      expected.startsWith('number:') ||
      (input.text !== undefined && (!input.text.trim() || Number.isFinite(Number(input.text))))
    ) {
      const key = field.split('.').at(-1)!.toLowerCase();
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        true,
        ts.LanguageVariant.Standard,
        input.field,
      );
      let named = false;
      for (
        let token = scanner.scan();
        token !== ts.SyntaxKind.EndOfFileToken;
        token = scanner.scan()
      ) {
        if (
          (token === ts.SyntaxKind.StringLiteral ||
            token === ts.SyntaxKind.NoSubstitutionTemplateLiteral) &&
          scanner
            .getTokenValue()
            .toLowerCase()
            .split(/[^\w$]+/)
            .includes(key)
        )
          named = true;
      }
      if (!named) return;
    }
    paths.push(field);
  }
  const args: string[] = [];
  for (const arg of read.arguments) {
    const name = path(arg);
    if (!name || name === 'none' || aliases.has(name.split('.')[0]!) || sensitive.test(name)) break;
    // The same lookup runs before the edit, when the new value is absent.
    if (inputs.some((input) => input.value === name)) return;
    args.push(name);
  }
  const named = args.length === read.arguments.length;
  if (id) {
    const scope = id.slice(0, id.indexOf('id='));
    if (
      paths.some((p) => !p.startsWith(scope)) ||
      inputs.some((input) => input.value === id?.split('=')[1])
    )
      return;
  }
  if (report) {
    if (inputs.length < 2 || inputs.length > 4 || sensitive.test(paths.join(' '))) return;
    const line = read.getSourceFile().getLineAndCharacterOfPosition(read.getStart()).line + 1;
    if (paths.length !== inputs.length || new Set(paths).size !== paths.length) return;
    report({ line, helper, ...(named ? { args } : {}), fields: paths });
    return;
  }
  if (!named || paths.length !== inputs.length || (id && paths.includes(id.split('=')[0]!))) return;
  if (sensitive.test([helper, ...args, ...paths, id].join(' '))) return;
  try {
    const hint = readOptions(helper, paths.join(','), args.join(',') || 'none', id)!;
    validateReader(ts, hint, fn, prefix, inputs.length);
    return hint;
  } catch {
    // A non-replayable assertion must not disable editor-based exploration.
    return;
  }
}

// A spec may verify a read even when its editor cannot be replayed. Report
// source locations only. This path must never supply a runnable reader.
export function findReadAssertion(ts: typeof TS, fn: TS.Expression | undefined, sensitive: RegExp) {
  if (!fn || !ts.isArrowFunction(fn) || !ts.isBlock(fn.body)) return;
  const sites = readSites(ts, fn.body, sensitive);
  if (!sites.length) return;
  // Repeated checks of one helper point to its first call. They never share field evidence.
  const site = sites.every((s) => s.helper === sites[0]!.helper) ? sites[0] : undefined;
  const statements = fn.body.statements;
  const inputs: Input[] = [];
  let submitted = false;
  const found: ReadAssertion[] = [];
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i]!;
    const action =
      ts.isExpressionStatement(stmt) && ts.isAwaitExpression(stmt.expression)
        ? stmt.expression.expression
        : undefined;
    if (action && ts.isCallExpression(action)) {
      const name = action.expression.getText();
      if (/\.(?:fill|check|uncheck)$/.test(name)) {
        if (submitted) return site;
        const toggle = !name.endsWith('.fill');
        const arg = action.arguments[name === 'page.fill' ? 1 : 0];
        if (sensitive.test(stmt.getText())) return;
        const field = /^page\.(?:fill|check|uncheck)$/.test(name)
          ? (action.arguments[0]?.getText() ?? '')
          : name;
        if (toggle) inputs.push({ field, toggle, value: String(name.endsWith('.check')) });
        else if (arg && ts.isStringLiteralLike(arg))
          inputs.push({ field, toggle, value: arg.getText(), text: arg.text });
        else if (arg && /^[\w$]+(?:\.[\w$]+)*$/.test(arg.getText()))
          inputs.push({ field, toggle, value: arg.getText() });
        else return site;
        continue;
      }
      if (inputs.length && /(?:^|\.)(?:click$|save|submit|update)/i.test(name)) {
        submitted = true;
        continue;
      }
    }
    if (
      !submitted ||
      !(ts.isVariableStatement(stmt) || /^(?:await\s+)?expect[.(]/.test(stmt.getText()))
    )
      continue;
    const tail = [stmt];
    for (let j = i + 1; j < statements.length; j++) {
      const next = statements[j]!;
      if (!/^(?:await\s+)?expect[.(]/.test(next.getText())) break;
      i = j;
      if (!/\.toHaveLength\(/.test(next.getText())) tail.push(next);
    }
    inferReader(ts, fn, '', inputs, tail, sensitive, (assertion) => found.push(assertion));
  }
  const matches = found.filter((r) =>
    sites.some((s) => r.line === s.line && r.helper === s.helper),
  );
  return matches.length === 1 ? matches[0] : site;
}
