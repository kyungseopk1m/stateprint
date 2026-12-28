import type TS from 'typescript';

export interface ReadHelper {
  helper: string;
  args: string[];
  fields: string[];
  id?: { path: string; expected: string };
}

function path(value: string) {
  if (
    !value
      .split('.')
      .every(
        (key) =>
          /^[a-zA-Z_$][\w$]*$/.test(key) &&
          !['__proto__', 'constructor', 'prototype'].includes(key),
      )
  )
    throw new Error('Use dot-separated names for the read helper, arguments and fields.');
  return value;
}

export function readOptions(
  helper?: string,
  fields?: string,
  args?: string,
  id?: string,
): ReadHelper | undefined {
  if (!helper && !fields && !args && !id) return;
  if (!helper || !fields) throw new Error('Use --read-helper and --read-fields together.');
  const names = fields.split(',').map(path);
  if (new Set(names).size !== names.length) throw new Error('Use distinct paths in --read-fields.');
  const reader: ReadHelper = {
    helper: path(helper),
    args: args === 'none' ? [] : (args ?? 'page').split(',').map(path),
    fields: names,
  };
  if (id) {
    const [field, expected, extra] = id.split('=');
    if (!field || !expected || extra !== undefined)
      throw new Error('Use --read-id path=expectedId.');
    reader.id = { path: path(field), expected: path(expected) };
  }
  return reader;
}

// Only names retained in the generated test can be passed to a reader.
// Never accept arbitrary expressions, calls or literals from the command line.
export function validateReader(
  ts: typeof TS,
  reader: ReadHelper,
  fn: TS.ArrowFunction,
  prefix: string,
  count: number,
) {
  if (reader.fields.length !== count)
    throw new Error('Provide one --read-fields path per input in source order.');
  const names = new Set<string>();
  function bind(name: TS.BindingName) {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const item of name.elements) if (ts.isBindingElement(item)) bind(item.name);
  }
  function declarations(statements: TS.NodeArray<TS.Statement>) {
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) bind(stmt.name);
      if (ts.isVariableStatement(stmt))
        for (const d of stmt.declarationList.declarations) bind(d.name);
      if (!ts.isImportDeclaration(stmt)) continue;
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) bind(clause.name);
      const imports = clause.namedBindings;
      if (imports && ts.isNamespaceImport(imports)) bind(imports.name);
      if (imports && ts.isNamedImports(imports))
        for (const entry of imports.elements) if (!entry.isTypeOnly) bind(entry.name);
    }
  }
  for (let n: TS.Node | undefined = fn.parent; n; n = n.parent)
    if (ts.isSourceFile(n) || ts.isBlock(n)) declarations(n.statements);
  for (const param of fn.parameters) bind(param.name);
  declarations(ts.createSourceFile('setup.ts', prefix, ts.ScriptTarget.Latest).statements);
  const inputs = [reader.helper, ...reader.args];
  if (reader.id) inputs.push(reader.id.expected);
  for (const input of inputs) {
    const root = path(input).split('.')[0]!;
    if (!names.has(root) || /^sp[A-Z]|^stateprint$/.test(root))
      throw new Error('Read helpers and arguments must be in scope before the selected inputs.');
  }
}
