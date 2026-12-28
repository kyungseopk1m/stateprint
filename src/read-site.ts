import type TS from 'typescript';

export type ReadSite = { line: number; helper: string };

export function readName(name: string) {
  const method = name.split('.').at(-1)!;
  return (
    /^(?:get|fetch|read|load|find|lookup|retrieve)(?:[A-Z_]|$)/.test(method) &&
    !/^(?:get(?:By(?!Id$)|Attribute|Text|Value|Title|Locator|Role|BoundingBox)|find$)/.test(
      method,
    ) &&
    !/(?:Or|And)(?:[A-Z_]|$)|_(?:or|and)_/.test(method)
  );
}

function valueMatcher(ts: typeof TS, call: TS.CallExpression) {
  let access = call.parent;
  if (ts.isPropertyAccessExpression(access) && access.name.text === 'not') access = access.parent;
  return (
    ts.isPropertyAccessExpression(access) &&
    ts.isCallExpression(access.parent) &&
    /^(?:toBe(?:Defined|Undefined|Null|Truthy|Falsy|GreaterThan|LessThan)?|toEqual|toStrictEqual|toMatch(?:Object)?|toContain(?:Equal)?|toHave(?:Length|Property))$/.test(
      access.name.text,
    )
  );
}

// Locate a possible read even if a transformation, a loop or a page object
// prevents replay. Only source locations and names leave this pass.
export function readSites(ts: typeof TS, body: TS.Block, sensitive: RegExp): ReadSite[] {
  const sites = new Map<number, ReadSite>();
  const locals = new Map<string, TS.Expression>();
  let edited = false;
  let boundary = -1;
  let polled = false;

  function trace(node: TS.Node, seen: Set<TS.Node>) {
    if (node.pos < boundary || seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const source = locals.get(node.text);
      if (source) trace(source, seen);
      return;
    }
    if (ts.isPropertyAccessExpression(node)) return trace(node.expression, seen);
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText().replace(/\s+\.\s*/g, '.');
      if (
        /^[\w$]+(?:\.[\w$]+)*$/.test(name) &&
        !sensitive.test(name) &&
        (readName(name) ||
          /(?:^|\.)(?:list[A-Z]\w*|saved[A-Z]\w*)$|\.saved$/.test(name) ||
          (name.endsWith('.gql') &&
            /^\s*['"\x60]\s*query\b/.test(node.arguments[0]?.getText() ?? '')))
      ) {
        const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
        sites.set(node.pos, { line, helper: name });
        return;
      }
    }
    ts.forEachChild(node, (child) => trace(child, seen));
  }

  function visit(node: TS.Node) {
    if (
      ts.isFunctionLike(node) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression.getText() === 'test.step')
    )
      return;
    if (ts.isBlock(node)) {
      const outer = new Map(locals);
      ts.forEachChild(node, visit);
      locals.clear();
      for (const [name, value] of outer) locals.set(name, value);
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) locals.set(node.name.text, node.initializer);
      else
        for (const part of node.name.elements)
          if (ts.isBindingElement(part) && ts.isIdentifier(part.name))
            locals.set(part.name.text, node.initializer);
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText().replace(/\s+\.\s*/g, '.');
      if (/\.(fill|uncheck|check)$/.test(name)) {
        edited = true;
        polled = false;
        boundary = -1;
      } else if (
        edited &&
        /(?:^|\.)(?:click$|save(?:$|[A-Z_])|submit|blur$|press$|clock\.runFor$)|Save$/.test(name)
      ) {
        // A later action following a poll may verify a different operation.
        boundary = polled ? -1 : node.end;
      }
      if (
        boundary >= 0 &&
        (name === 'expect' || name === 'expect.poll') &&
        valueMatcher(ts, node) &&
        node.arguments[0]
      ) {
        if (name === 'expect.poll') polled = true;
        const arg = node.arguments[0];
        if (
          name === 'expect.poll' &&
          ts.isIdentifier(arg) &&
          readName(arg.text) &&
          !sensitive.test(arg.text)
        ) {
          const line = arg.getSourceFile().getLineAndCharacterOfPosition(arg.getStart()).line + 1;
          sites.set(arg.pos, { line, helper: arg.text });
        } else trace(arg, new Set());
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
  return [...sites.values()];
}
