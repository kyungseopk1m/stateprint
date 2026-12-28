import type TS from 'typescript';

export interface EditorPlan {
  object?: { name: string; create: string };
  reopen?: string;
  count: number;
  fixtures: Set<string>;
}

// One instance per tab. A locator, an opener and a save must all agree on
// the instance. Never copy the original page object into another tab.
export function editorCalls(
  ts: typeof TS,
  locals: Map<string, TS.Expression>,
  plan: EditorPlan,
  sensitive: RegExp,
  options: { pageObject?: string; reopenHelper?: string; save?: string },
) {
  const [fixture, factory] = options.pageObject?.split('=') ?? [];
  function usesPage(node: TS.Node, seen = new Set<string>()): boolean {
    if (ts.isIdentifier(node)) {
      if (node.text === 'page' || plan.fixtures.has(node.text)) return true;
      const value = locals.get(node.text);
      if (!value || seen.has(node.text)) return false;
      seen.add(node.text);
      return usesPage(value, seen);
    }
    return !!ts.forEachChild(node, (child) => usesPage(child, seen) || undefined);
  }

  function stable(n: TS.Expression): boolean {
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return true;
    while (ts.isPropertyAccessExpression(n) && !n.questionDotToken) n = n.expression;
    return ts.isIdentifier(n) && n.text !== 'tab' && locals.has(n.text) && !usesPage(n);
  }

  function args(values: readonly TS.Expression[], tab?: string) {
    if (tab && values[0]?.getText() !== 'page') return;
    const rest = values.slice(tab ? 1 : 0);
    if (!rest.every(stable)) return;
    return [...(tab ? [tab] : []), ...rest.map((v) => v.getText())].join(', ');
  }

  function bind(name: string) {
    if (plan.object) return plan.object.name === name;
    let create: string;
    if (fixture) {
      if (name !== fixture || !factory || locals.has(name)) return false;
      create = (factory.startsWith('new:') ? 'new ' : '') + 'spFactory(tab)';
    } else {
      const init = locals.get(name);
      if (!init) return false;
      const opened = ts.isAwaitExpression(init);
      const call = opened ? init.expression : init;
      if (
        !(ts.isCallExpression(call) || ts.isNewExpression(call)) ||
        !ts.isIdentifier(call.expression) ||
        !call.arguments ||
        (ts.isCallExpression(call) && call.questionDotToken)
      )
        return false;
      const fn = call.expression.text;
      if (fn === 'tab' || fn === 'page') return false;
      if (opened) {
        if (fn !== options.reopenHelper || !ts.isCallExpression(call)) return false;
      } else if (
        ts.isCallExpression(call) &&
        (!/(?:Page|Editor|Driver|Form|Dialog|Pom)$/.test(fn) ||
          /^(?:open|show|save|delete|submit|update|add|seed|register|createAnd)/.test(fn))
      )
        return false;
      const params = args(call.arguments, 'tab');
      if (!params) return false;
      create =
        (opened ? 'await ' : ts.isNewExpression(call) ? 'new ' : '') + fn + '(' + params + ')';
    }
    plan.object = { name, create };
    return true;
  }

  function simple(a: TS.Expression) {
    return (
      ts.isStringLiteralLike(a) ||
      ts.isNumericLiteral(a) ||
      (ts.isObjectLiteralExpression(a) &&
        a.properties.every(
          (p) =>
            ts.isPropertyAssignment(p) &&
            ts.isIdentifier(p.name) &&
            (ts.isStringLiteralLike(p.initializer) ||
              p.initializer.kind === ts.SyntaxKind.TrueKeyword ||
              ts.isRegularExpressionLiteral(p.initializer)),
        ))
    );
  }

  function locator(expr: TS.Expression, seen = new Set<string>()): string | undefined {
    if (ts.isIdentifier(expr)) {
      if (expr.text === 'page' || seen.has(expr.text)) return;
      if (bind(expr.text)) return 'spObject(page)';
      const init = locals.get(expr.text);
      seen.add(expr.text);
      if (init) return locator(init, seen);
      return;
    }
    // A file-local selector may receive the dialog rather than a Page.
    if (
      ts.isCallExpression(expr) &&
      !expr.questionDotToken &&
      ts.isIdentifier(expr.expression) &&
      expr.arguments.length === 1
    ) {
      const arg = expr.arguments[0]!;
      const name = expr.expression.text;
      if (locals.has(name) || !ts.isIdentifier(arg)) return;
      for (const stmt of expr.getSourceFile().statements) {
        if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const))
          continue;
        for (const decl of stmt.declarationList.declarations) {
          const fn = decl.initializer;
          if (
            !ts.isIdentifier(decl.name) ||
            decl.name.text !== name ||
            !fn ||
            !ts.isArrowFunction(fn) ||
            fn.parameters.length !== 1 ||
            !ts.isIdentifier(fn.parameters[0]!.name) ||
            !ts.isCallExpression(fn.body) ||
            !ts.isPropertyAccessExpression(fn.body.expression)
          )
            continue;
          const member = fn.body.expression;
          if (
            member.expression.getText() === fn.parameters[0]!.name.text &&
            /^(?:locator|getBy(?:Role|Label|Text|TestId|Placeholder|Title|AltText))$/.test(
              member.name.text,
            ) &&
            fn.body.arguments.every(simple) &&
            bind(arg.text)
          ) {
            if (sensitive.test(fn.body.getText()))
              throw new Error('Cannot generate checks for credential fields.');
            return name + '(spObject(page))';
          }
        }
      }
      return;
    }
    const member = ts.isCallExpression(expr) ? expr.expression : expr;
    if (!ts.isPropertyAccessExpression(member) || member.questionDotToken) return;
    const key = member.name.text;
    if (
      /^(?:open|show|create|delete|remove|save|submit|update|goto|press|fill|set|check|uncheck|clear|click|evaluate|type)(?:[A-Z_]|$)/.test(
        key,
      ) &&
      !/(?:button|btn|input|field|checkbox|selector|locator)$/i.test(key)
    )
      return;
    if (ts.isCallExpression(expr) && (expr.questionDotToken || !expr.arguments.every(simple)))
      return;
    const base = locator(member.expression, seen);
    if (base) return base + expr.getText().slice(member.expression.getWidth());
  }

  function method(call: TS.CallExpression, opening: boolean) {
    if (call.questionDotToken) return;
    const callee = call.expression;
    const tab = opening ? 'tab' : 'page';
    const name = callee.getText();
    if (
      /^(?:.*\.)?(?:create|add|delete|remove|register|publish|destroy|reset)(?:[A-Z_]|$)/.test(name)
    )
      return;
    if (opening ? name !== options.reopenHelper : options.save && name !== options.save) return;
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      !callee.questionDotToken
    ) {
      if (
        !opening &&
        !options.save &&
        !/^(?:save|submit|update|saveChanges|clickSave|clickUpdate)$/.test(callee.name.text)
      )
        return;
      if (bind(callee.expression.text)) {
        const params = args(call.arguments);
        if (params !== undefined)
          return 'await spObject(' + tab + ').' + callee.name.text + '(' + params + ');';
        return;
      }
      // A namespace can hide arbitrary actions. Require an explicit helper name.
      if (
        (!opening && !options.save) ||
        locals.has(callee.expression.text) ||
        plan.fixtures.has(callee.expression.text)
      )
        return;
    } else if (!ts.isIdentifier(callee) || (!opening && !options.save)) return;
    if (
      !opening &&
      plan.object &&
      call.arguments.length === 2 &&
      call.arguments[0]?.getText() === 'page' &&
      call.arguments[1]?.getText() === plan.object.name
    )
      return 'await ' + name + '(page, spObject(page));';
    const params = args(call.arguments, tab);
    if (params && !/^tab(?:\.|$)/.test(name)) return 'await ' + name + '(' + params + ');';
  }

  function setup(statements: readonly TS.Statement[], end: number) {
    if (!options.reopenHelper) return;
    for (const stmt of statements) {
      if (stmt.end > end) break;
      // Even an unsupported second call could change the selected record.
      function inspect(node: TS.Node) {
        if (ts.isCallExpression(node) && node.expression.getText() === options.reopenHelper) {
          const awaited = node.parent;
          if (!ts.isAwaitExpression(awaited)) throw new Error('Expected an awaited reopen helper.');
          if (awaited.parent === stmt && ts.isExpressionStatement(stmt)) {
            const code = method(node, true);
            if (!code) throw new Error('Unsupported reopen helper arguments.');
            plan.reopen = code;
          } else {
            const decl = awaited.parent;
            if (
              !ts.isVariableDeclaration(decl) ||
              decl.parent.parent !== stmt ||
              !ts.isIdentifier(decl.name) ||
              plan.object?.name !== decl.name.text ||
              !plan.object.create.startsWith('await ')
            )
              throw new Error('The reopen helper must return the selected editor.');
          }
          plan.count++;
        }
        ts.forEachChild(node, inspect);
      }
      inspect(stmt);
    }
  }
  return { locator, save: (call: TS.CallExpression) => method(call, false), setup };
}

// Fixtures are opaque. The user supplies the factory exported next to test.
export function factoryImport(ts: typeof TS, fn: TS.ArrowFunction, spec: string) {
  const [name, raw] = spec.split('=');
  const factory = raw!.replace(/^new:/, '');
  const fixtures = fn.parameters[0]?.name;
  if (
    !fixtures ||
    !ts.isObjectBindingPattern(fixtures) ||
    !fixtures.elements.some((e) => ts.isIdentifier(e.name) && e.name.text === name)
  )
    throw new Error('Choose an existing page object fixture.');
  for (const stmt of fn.getSourceFile().statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue;
    const imports = stmt.importClause?.namedBindings;
    if (
      imports &&
      ts.isNamedImports(imports) &&
      imports.elements.some((i) => !i.isTypeOnly && i.name.text === 'test')
    )
      return (
        'import { ' + factory + ' as spFactory } from ' + stmt.moduleSpecifier.getText() + ';\n'
      );
  }
  throw new Error('Import test and the editor factory from the same module.');
}
