import type TS from 'typescript';

export type Trace = { fields: number[]; save: number; external: boolean };

// Only coordinates cross the runner boundary. Never interpret a locator or
// value from reporter metadata as source code.
export function runtimePlan(
  ts: typeof TS,
  file: TS.SourceFile,
  testLine: number,
  trace: Trace,
  requested?: string,
) {
  const fail = (): never => {
    throw new Error('Cannot isolate the observed inputs and save.');
  };
  const line = (n: TS.Node) => file.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const actionLine = (call: TS.CallExpression) =>
    line(ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call);
  const removed: TS.Statement[] = [];
  const aliases = new Set<string>();
  let body: TS.Block | undefined;
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const imports = stmt.importClause?.namedBindings;
    if (imports && ts.isNamedImports(imports))
      for (const i of imports.elements)
        if (i.propertyName?.text === 'test' && i.name.text.endsWith('Test'))
          aliases.add(i.name.text);
  }
  function visit(n: TS.Node) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const fn = n.arguments.at(-1);
      if (fn && ts.isArrowFunction(fn) && ts.isBlock(fn.body)) {
        if (n.expression.text === 'test' && line(n) === testLine) body = fn.body;
        if (
          aliases.has(n.expression.text) &&
          ts.isExpressionStatement(n.parent) &&
          n.parent.parent === file
        )
          removed.push(n.parent);
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(file);
  if (!body || trace.fields.length < 2 || new Set(trace.fields).size !== trace.fields.length)
    return fail();
  const fields = (requested ? requested.split(',').map(Number) : trace.fields.slice()).sort(
    (a, b) => a - b,
  );
  if (fields.length > 4) throw new Error('Choose two observed input lines with --runtime-pair.');
  if (fields[0] === fields[1] || fields.some((n) => !trace.fields.includes(n))) return fail();
  const calls = body.statements.map((stmt) => {
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isAwaitExpression(stmt.expression) &&
      ts.isCallExpression(stmt.expression.expression)
    )
      return stmt.expression.expression;
  });
  const input = (i: number) => {
    const call = calls[i];
    if (
      call &&
      ts.isPropertyAccessExpression(call.expression) &&
      /^(fill|check|uncheck)$/.test(call.expression.name.text)
    )
      return call.expression.expression.getText();
  };
  // A local helper's steps point into its definition. Let the normal
  // splitter validate the complete body, then require an exact line match.
  const localHelpers = calls.filter(
    (c) =>
      c &&
      !c.expression.getText().startsWith('page.') &&
      /^(?:\w+\.)?(?:fill|enter|edit|set)[A-Z_]\w*$/.test(c.expression.getText()),
  );
  if (
    trace.fields.every(
      (n) => n < line(body!) || n > file.getLineAndCharacterOfPosition(body!.end).line + 1,
    )
  ) {
    if (localHelpers.length !== 1 || requested || trace.external) return fail();
    const selected = localHelpers[0]!;
    const save = calls[calls.indexOf(selected) + 1];
    if (!save || !ts.isPropertyAccessExpression(save.expression)) return fail();
    const name = save.expression.name.text;
    if (
      !(name === 'click' && actionLine(save) === trace.save) &&
      !['save', 'submit', 'update', 'saveChanges'].includes(name)
    )
      return fail();
    return { source: file.text, fields, editHelper: selected.expression.getText() };
  }
  const indexes = trace.fields.map((n) => {
    const matches = calls.flatMap((c, i) => (c && actionLine(c) === n && input(i) ? [i] : []));
    return matches.length === 1 ? matches[0]! : -1;
  });
  if (indexes.some((i) => i < 0)) return fail();
  let first = Math.min(...indexes);
  const last = Math.max(...indexes);
  const save = calls[last + 1];
  if (!save) return fail();
  let helper: string | undefined;
  if (trace.external) {
    if (
      !ts.isIdentifier(save.expression) ||
      !/^save[A-Z_]\w*$/.test(save.expression.text) ||
      save.arguments.length !== 1 ||
      save.arguments[0]?.getText() !== 'page'
    )
      return fail();
    helper = save.expression.text;
  } else if (
    actionLine(save) !== trace.save ||
    !ts.isPropertyAccessExpression(save.expression) ||
    save.expression.name.text !== 'click'
  )
    return fail();
  const controls = new Set(indexes.map(input));
  if (controls.size !== indexes.length) return fail();
  while (first > 0 && input(first - 1) && controls.has(input(first - 1))) first--;
  for (let i = first; i <= last; i++) {
    const c = calls[i];
    if (!c) return fail();
    if (input(i) && controls.has(input(i))) {
      if (indexes.includes(i) && fields.includes(actionLine(c))) continue;
      if (!c.arguments.every((a) => ts.isStringLiteralLike(a) || ts.isIdentifier(a))) return fail();
    } else if (!/^expect\(page\.getBy\w+\([^()]+\)\)\.toHaveValue\([\w.]+\)$/.test(c.getText()))
      return fail();
    removed.push(body.statements[i]!);
  }
  let source = file.text;
  for (const stmt of removed.sort((a, b) => b.pos - a.pos)) {
    source =
      source.slice(0, stmt.getStart()) +
      stmt.getText().replace(/[^\r\n]/g, ' ') +
      source.slice(stmt.end);
  }
  return { source, fields, helper };
}
