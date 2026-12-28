import type TS from 'typescript';

export function domPlan(ts: typeof TS, file: TS.SourceFile, line: number, pair?: string) {
  const at = (node: TS.Node) => file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  let body: TS.Block | undefined;
  function visit(node: TS.Node) {
    if (ts.isCallExpression(node) && node.expression.getText() === 'test' && at(node) === line) {
      const fn = node.arguments.at(-1);
      if (
        fn &&
        ts.isArrowFunction(fn) &&
        ts.isBlock(fn.body) &&
        fn.parameters[0] &&
        ts.isObjectBindingPattern(fn.parameters[0].name) &&
        fn.parameters[0].name.elements.some((e) => e.name.getText() === 'page')
      )
        body = fn.body;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (!body || /\bspDom\w*\b/.test(file.text)) return;
  const rows = body.statements.flatMap((stmt, i) => {
    if (
      !ts.isExpressionStatement(stmt) ||
      !ts.isAwaitExpression(stmt.expression) ||
      !ts.isCallExpression(stmt.expression.expression)
    )
      return [];
    const call = stmt.expression.expression;
    return [
      {
        stmt,
        i,
        call,
        line: at(
          ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression,
        ),
      },
    ];
  });
  const wanted = pair?.split(',').map(Number);
  const fills = rows.filter(
    ({ call, line }) =>
      (!wanted || wanted.includes(line)) &&
      ((ts.isPropertyAccessExpression(call.expression) &&
        call.expression.name.text === 'fill' &&
        call.arguments.length === 1) ||
        (wanted &&
          ts.isIdentifier(call.expression) &&
          /^fill[A-Z_]\w*$/.test(call.expression.text) &&
          call.arguments.length === 2)),
  );
  if (fills.length !== 2 || fills[0]!.line === fills[1]!.line) return;
  const [first, last] = [fills[0]!, fills[1]!];
  const saves = rows.filter(
    ({ call, i }) =>
      i > last.i &&
      ((/^save[A-Z_]\w*$/.test(call.expression.getText()) &&
        call.arguments.length === 1 &&
        call.arguments[0]!.getText() === 'page') ||
        (ts.isPropertyAccessExpression(call.expression) &&
          call.expression.name.text === 'click' &&
          /['"](?:button-)?(?:Save|Update|Apply|Submit)\b/i.test(call.expression.getText()))),
  );
  if (saves.length !== 1) return;
  const save = saves[0]!;
  const changes: { stmt: TS.Statement; text: string }[] = [];
  for (const { stmt, call } of fills) {
    const custom = ts.isIdentifier(call.expression);
    const locator = custom
      ? call.arguments[0]!.getText()
      : (call.expression as TS.PropertyAccessExpression).expression.getText();
    if (
      !/^page\.(?:getBy\w+|locator)\(/.test(locator) ||
      /password|secret|token|credential|passcode/i.test(stmt.getText())
    )
      return;
    changes.push({
      stmt,
      text:
        'await spDom.fill(' +
        locator +
        ', ' +
        call.arguments.at(-1)!.getText() +
        (custom ? ', ' + call.expression.getText() : '') +
        ');',
    });
  }
  changes.push({
    stmt: save.stmt,
    text:
      "test.info().annotations.push({type:'stateprint-dom',description:await spDom.save(async()=>" +
      save.call.getText() +
      ')});',
  });
  let observed = file.text;
  for (const { stmt, text } of changes.reverse())
    observed = observed.slice(0, stmt.getStart()) + text + observed.slice(stmt.end);
  const pos = body.getStart() + 1;
  observed =
    observed.slice(0, pos) +
    "const spDom=(await import('stateprint/dom')).observeForm(page);" +
    observed.slice(pos);
  // Keep the original setup and submit call. Only drop recognized input
  // operations when the user has explicitly selected a pair.
  let reduced = file.text;
  for (let i = save.i - 1; i >= first.i; i--) {
    if (i === first.i || i === last.i) {
      const { call, stmt } = i === first.i ? first : last;
      if (ts.isIdentifier(call.expression)) {
        if (stmt.getText().includes('\n')) return;
        reduced =
          reduced.slice(0, stmt.getStart()) +
          'await ' +
          call.arguments[0]!.getText() +
          '.fill(' +
          call.arguments[1]!.getText() +
          ');' +
          reduced.slice(stmt.end);
      }
      continue;
    }
    const stmt = body.statements[i]!;
    if (/^await expect\(page\.getBy\w+\([^()]+\)\)\.toHaveValue\([\w.]+\)/.test(stmt.getText()))
      continue;
    const call = rows.find((row) => row.i === i)?.call;
    if (!wanted || !call || !ts.isPropertyAccessExpression(call.expression)) return;
    const receiver = call.expression.expression.getText();
    const args = call.arguments;
    const plain = (arg: TS.Expression): boolean =>
      ts.isStringLiteralLike(arg) ||
      ts.isIdentifier(arg) ||
      (ts.isPropertyAccessExpression(arg) && plain(arg.expression));
    const action = call.expression.name.text;
    const input = /^page\.getBy(?:Label|TestId|Placeholder)\((['"])[^'"\n]+\1\)$/.test(receiver);
    const upload =
      action === 'setInputFiles' &&
      receiver === 'page' &&
      args.length === 2 &&
      args.every((arg) => ts.isStringLiteralLike(arg));
    const chip =
      action === 'click' &&
      args.length === 0 &&
      /^page\.getByTestId\(['"][\w-]+-\d+['"]\)\.getByRole\(['"]button['"]\)$/.test(receiver) &&
      ['fill', 'press'].every((method, index) =>
        rows.some(
          (row) =>
            row.i === i + 1 + index &&
            row.call.expression.getText() ===
              receiver.replace(/-\d+(['"])\).*/, '-input$1).' + method),
        ),
      );
    if (
      !(
        upload ||
        chip ||
        (input &&
          args.length === 1 &&
          ((action === 'fill' && plain(args[0]!)) ||
            (action === 'press' &&
              args[0]!.getText().slice(1, -1) === 'Enter' &&
              ts.isStringLiteralLike(args[0]!))))
      )
    )
      return;
    if (/delete|remove|publish|register|submit|password|token|secret/i.test(stmt.getText())) return;
    reduced =
      reduced.slice(0, stmt.getStart()) +
      stmt.getText().replace(/[^\r\n]/g, ' ') +
      reduced.slice(stmt.end);
  }
  return {
    observed,
    reduced,
    trace: {
      fields: fills.map((f) => f.line),
      save: save.line,
      external: ts.isIdentifier(save.call.expression),
    },
  };
}
