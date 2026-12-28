import type TS from 'typescript';

// Expand only a straight-line set of inputs. The caller retains its own save.
export function splitInputs(
  ts: typeof TS,
  call: TS.CallExpression,
  locals: Map<string, TS.Expression>,
  sensitive: RegExp,
  dependency?: { source: string; specifier: string },
  runtime = false,
) {
  const spec = call.getSourceFile();
  const file = dependency
    ? ts.createSourceFile('helper.ts', dependency.source, ts.ScriptTarget.Latest, true)
    : spec;
  const invalid = (): never => {
    throw new Error('Choose a local async helper with only independent input calls.');
  };
  const target = call.expression;
  let root = 'page';
  let pageProperty = false;
  let receiver = '';
  function validateBinding(name: string) {
    if (!dependency) return;
    for (const stmt of spec.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier) ||
        ![
          dependency.specifier,
          dependency.specifier + '.js',
          dependency.specifier + '.ts',
        ].includes(stmt.moduleSpecifier.text) ||
        stmt.importClause?.isTypeOnly
      )
        continue;
      const names = stmt.importClause?.namedBindings;
      if (
        names &&
        ts.isNamedImports(names) &&
        names.elements.some((e) => !e.propertyName && !e.isTypeOnly && e.name.text === name)
      )
        return;
    }
    invalid();
  }
  const args = [...call.arguments];
  let fn: TS.FunctionDeclaration | TS.ArrowFunction | TS.MethodDeclaration | undefined;
  if (ts.isIdentifier(target)) {
    validateBinding(target.text);
    if (locals.has(target.text) || args.shift()?.getText() !== 'page') return invalid();
    for (const stmt of file.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === target.text) fn = stmt;
      if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const)
        for (const decl of stmt.declarationList.declarations)
          if (
            decl.name.getText() === target.text &&
            decl.initializer &&
            ts.isArrowFunction(decl.initializer)
          )
            fn = decl.initializer;
    }
    receiver = 'page';
  } else if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
    receiver = target.expression.text;
    const init = locals.get(receiver);
    if (!init || !ts.isNewExpression(init) || !ts.isIdentifier(init.expression)) return invalid();
    validateBinding(init.expression.text);
    for (const stmt of file.statements)
      if (ts.isClassDeclaration(stmt) && stmt.name?.text === init.expression.text)
        for (const member of stmt.members)
          if (ts.isMethodDeclaration(member) && member.name.getText() === target.name.text)
            fn = member;
    // A parameter property stores the very Page passed by the test. Reading
    // it outside the class would break TypeScript when the property is private.
    if (fn && ts.isMethodDeclaration(fn) && ts.isClassDeclaration(fn.parent)) {
      const ctor = fn.parent.members.find(ts.isConstructorDeclaration);
      const param = ctor?.parameters[0];
      pageProperty =
        init.arguments?.[0]?.getText() === 'page' &&
        !!ctor?.body &&
        !ctor.body.statements.length &&
        !!param &&
        param.name.getText() === 'page' &&
        ts.isParameterPropertyDeclaration(param, ctor);
    }
    root = 'this';
  }
  if (
    !fn ||
    !fn.body ||
    !ts.isBlock(fn.body) ||
    !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
    fn.asteriskToken ||
    call.questionDotToken
  )
    return invalid();
  if (dependency) {
    let decl: TS.Node = fn;
    while (decl.parent !== file) decl = decl.parent;
    if (
      !ts.canHaveModifiers(decl) ||
      !ts.getModifiers(decl)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      return invalid();
  }
  const params = [...fn.parameters];
  if (root === 'page') {
    const p = params.shift();
    if (!p || !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken) return invalid();
    root = p.name.text;
  }
  if (params.length !== args.length || sensitive.test(fn.getText())) return invalid();
  const values = new Map<string, string>();
  function bind(key: string, arg: TS.Expression) {
    if (
      !(ts.isStringLiteralLike(arg) || (ts.isIdentifier(arg) && locals.has(arg.text))) ||
      values.has(key)
    )
      return invalid();
    values.set(key, arg.getText());
  }
  for (const [i, p] of params.entries()) {
    const arg = args[i]!;
    if (p.initializer || p.dotDotDotToken) return invalid();
    if (ts.isIdentifier(p.name) && ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return invalid();
        bind(p.name.text + '.' + prop.name.text, prop.initializer);
      }
    } else if (ts.isIdentifier(p.name)) bind(p.name.text, arg);
    else return invalid();
  }
  const inputs = fn.body.statements.map((stmt) => {
    if (!ts.isExpressionStatement(stmt) || !ts.isAwaitExpression(stmt.expression)) return invalid();
    const action = stmt.expression.expression;
    if (
      !ts.isCallExpression(action) ||
      action.questionDotToken ||
      !ts.isPropertyAccessExpression(action.expression) ||
      action.expression.questionDotToken
    )
      return invalid();
    const method = action.expression.name.text;
    const field = action.expression.expression;
    let node = field;
    while (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node)) {
      if (
        node.questionDotToken ||
        (ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name))
      )
        return invalid();
      if (ts.isCallExpression(node)) {
        if (
          !ts.isPropertyAccessExpression(node.expression) ||
          !node.arguments.every(
            (a) =>
              ts.isStringLiteralLike(a) ||
              ts.isNumericLiteral(a) ||
              (ts.isObjectLiteralExpression(a) &&
                a.properties.every(
                  (p) =>
                    ts.isPropertyAssignment(p) &&
                    ts.isIdentifier(p.name) &&
                    (ts.isStringLiteralLike(p.initializer) ||
                      p.initializer.kind === ts.SyntaxKind.TrueKeyword),
                )),
          )
        )
          return invalid();
        if (
          (receiver === 'page' || (pageProperty && field.getText().startsWith('this.page.'))) &&
          !/^(locator|getByRole|getByText|getByLabel|getByPlaceholder|getByTestId|first|last|nth)$/.test(
            node.expression.name.text,
          )
        )
          return invalid();
      }
      node = node.expression;
    }
    if (
      node.getText() !== root ||
      node === field ||
      (receiver === 'page' && !ts.isCallExpression(field))
    )
      return invalid();
    let value = '';
    if (method === 'fill' && action.arguments.length === 1) {
      const key = action.arguments[0]!.getText();
      value = values.get(key) ?? invalid();
      values.delete(key);
    } else if (!['check', 'uncheck'].includes(method) || action.arguments.length) return invalid();
    return {
      text:
        (pageProperty && field.getText().startsWith('this.page.')
          ? field.getText().slice(5)
          : receiver + field.getText().slice(node.getWidth())) +
        '.' +
        method +
        '(' +
        value +
        ')',
      line: file.getLineAndCharacterOfPosition(
        runtime ? action.expression.name.getStart() : action.getStart(),
      ).line + 1,
    };
  });
  if (values.size || inputs.length < 2 || inputs.length > 4) return invalid();
  return inputs;
}
