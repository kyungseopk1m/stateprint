import type TS from 'typescript';

export const editorTiming = { timeoutMs: 2500, confirmAfterMs: 150 };
export const defaultReadTiming = { timeoutMs: 2500, confirmAfterMs: 1250, finalConfirmAfterMs: 2000 };

export function readTiming(timeout?: string, confirmation?: string, final?: string) {
  function parse(flag: string, raw: string | undefined, fallback: number) {
    if (raw === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2_147_483_647)
      throw new Error(flag + ' must be an integer from 1 to 2147483647.');
    return Number(raw);
  }
  const confirmAfterMs = parse('--confirm-after-ms', confirmation, defaultReadTiming.confirmAfterMs);
  return {
    timeoutMs: parse('--read-timeout-ms', timeout, defaultReadTiming.timeoutMs),
    confirmAfterMs,
    finalConfirmAfterMs: parse(
      '--final-confirm-after-ms',
      final,
      confirmation === undefined ? defaultReadTiming.finalConfirmAfterMs : confirmAfterMs,
    ),
  };
}

export function describeTiming({ timeoutMs, confirmAfterMs, finalConfirmAfterMs }: typeof defaultReadTiming) {
  const last = finalConfirmAfterMs > confirmAfterMs
    ? `${confirmAfterMs} and ${finalConfirmAfterMs}`
    : String(finalConfirmAfterMs);
  return `Storage retries: ${timeoutMs} ms per save. Confirmation: ${confirmAfterMs} ms after save 1, ${last} ms after save 2.`;
}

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
