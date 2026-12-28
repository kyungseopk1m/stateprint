#!/usr/bin/env node
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const help = `Usage: stateprint generate <file.spec.ts> [options]

       stateprint record <loopback-url> --run [--write lost.spec.ts] [--help]
       stateprint explore <file.spec.ts> [--title <text>] [--run [--write]] [--json]
  --dom             Verify two changed inputs in a successful save request before replay
  --runtime         Observe one original test before deriving probes (requires --title and --run)
  --runtime-pair <a,b>    Select two observed input lines
  --run             Run a trusted test and edit disposable records (explore only)
  --project <name>  Select one Playwright project for exploration
  --config <path>   Playwright configuration for exploration
  --edit-line <n>   Start at this input line and repeat earlier setup in each probe
  --helper-file <path>    Read an explicitly imported helper from a sibling file
  --edit-helper <name>   Split a local input helper into separate fields (explore only)
  --page-object <pair>    Bind a fixture using name=factory or name=new:Class (explore only)
  --reopen-helper <name>  Repeat an existing open/show helper after each fresh navigation
  --infer-read            Use the suggested API read after review (explore only)
  --read-helper <name>    Read persisted values with an existing helper (explore only)
  --read-fields <paths>   Comma-separated result paths in input order
  --read-args <names>     Comma-separated arguments (default page, or none)
  --read-id <path=name>   Require the returned record ID to match a setup value
  --json            Emit the exploration report as JSON

Generate and explore default to preview. Generate never runs the source.
Run dependent Playwright projects first. Explore skips project dependencies.
Explore --run executes the original and derived tests against disposable data.
Explore --run --write keeps only stale regressions with passing controls.

  --title <text>    Select one exact test title
  --save <text>     Match a substring in the save locator or an exact helper name
  --ready <css>     Wait for a visible loaded-state marker in each editor
  --reopen <text>   Click this exact button on each new tab, including reads
  --cleanup <name>  Retain one awaited cleanup helper after the click
  --dry-run         Check eligibility without writing
  --write           Create sibling .stateprint files without replacing any
  --help            Show this help

Use only trusted specs with disposable data. Review generated tests before running.`;

async function main() {
  if (process.argv[2] === 'record') {
    const { record } = await import('./record-cli.js');
    return record(process.argv.slice(3));
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'edit-line': { type: 'string' },
      'helper-file': { type: 'string' },
      'edit-helper': { type: 'string' },
      'page-object': { type: 'string' },
      'infer-read': { type: 'boolean' },
      'read-helper': { type: 'string' },
      'read-fields': { type: 'string' },
      'read-args': { type: 'string' },
      'read-id': { type: 'string' },
      'reopen-helper': { type: 'string' },
      dom: { type: 'boolean' },
      runtime: { type: 'boolean' },
      'runtime-pair': { type: 'string' },
      run: { type: 'boolean' },
      json: { type: 'boolean' },
      project: { type: 'string' },
      config: { type: 'string' },
      title: { type: 'string' },
      save: { type: 'string' },
      ready: { type: 'string' },
      reopen: { type: 'string' },
      cleanup: { type: 'string' },
      write: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !process.argv.slice(2).length) {
    console.log(help);
    return;
  }
  const [command, input] = positionals;
  if ((command !== 'generate' && command !== 'explore') || !input || positionals.length !== 2)
    throw new Error(help);
  if (values.write && values['dry-run']) throw new Error('Choose --dry-run or --write.');
  if (
    !/\.(spec|test|e2e)\.[jt]s$/.test(input) ||
    /\.stateprint\.(spec|test|e2e)\.[jt]s$/.test(input)
  )
    throw new Error('Expected a .spec, .test or .e2e file in TypeScript or JavaScript.');
  if (Object.values(values).some((v) => v === ''))
    throw new Error('Option values cannot be empty.');
  if (command === 'explore') {
    if (values.write && !values.run) throw new Error('Explore needs --run to use --write.');
    if (values.run && values['dry-run']) throw new Error('Choose --dry-run or --run.');
    const { explore } = require('./explore.js') as typeof import('./explore.js');
    const line = values['edit-line'];
    if (line && (!/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(Number(line))))
      throw new Error('Expected a positive line number for --edit-line.');
    const helper = values['reopen-helper'];
    if (helper && values.reopen) throw new Error('Choose --reopen or --reopen-helper.');
    const editHelper = values['edit-helper'];
    if (
      editHelper &&
      (line || !/^(?:[a-zA-Z_$][\w$]*\.)?(?:fill|edit|enter|set)(?:[A-Z_]\w*)?$/.test(editHelper))
    )
      throw new Error('Choose a fill, edit, enter or set helper without --edit-line.');
    const helperFile = values['helper-file'];
    if (helperFile && (!editHelper || !/^[\w-][\w.-]*\.[jt]s$/.test(helperFile)))
      throw new Error('Use a sibling .ts or .js filename with --edit-helper.');
    const binding = values['page-object'];
    if (binding && !/^[a-zA-Z_$][\w$]*=(?:new:)?[a-zA-Z_$][\w$]*$/.test(binding))
      throw new Error('Use --page-object fixture=factory or fixture=new:Class.');
    if (helper && !/^(?:[a-zA-Z_$][\w$]*\.)?(?:open|show|startEdit)(?:[A-Z_]\w*)?$/.test(helper))
      throw new Error('Use the name of an open or show helper.');
    const { readOptions } = require('./read-helper.js') as typeof import('./read-helper.js');
    const reader = readOptions(
      values['read-helper'],
      values['read-fields'],
      values['read-args'],
      values['read-id'],
    );
    if (reader && values['infer-read'])
      throw new Error('Choose --infer-read or explicit --read-* options.');
    if (values.dom) values.runtime = true;
    const runtimePair = values['runtime-pair'];
    if (runtimePair && (!values.runtime || !/^[1-9]\d*,[1-9]\d*$/.test(runtimePair)))
      throw new Error('Use --runtime-pair with --runtime and two input lines.');
    if (
      values.runtime &&
      (!values.run ||
        !values.title ||
        reader ||
        values['infer-read'] ||
        editHelper ||
        binding ||
        values.save)
    )
      throw new Error(
        'Use --runtime with --title and --run without field, save or read overrides.',
      );
    return explore(input, {
      ...(runtimePair ? { runtimePair } : {}),
      ...(helperFile ? { helperFile } : {}),
      ...(editHelper ? { editHelper } : {}),
      ...(binding ? { pageObject: binding } : {}),
      ...(values['infer-read'] ? { inferRead: true } : {}),
      ...(reader ? { reader } : {}),
      ...values,
      ...(line ? { editLine: Number(line) } : {}),
      ...(helper ? { reopenHelper: helper } : {}),
    });
  }
  if (
    values.dom ||
    values.runtime ||
    values['runtime-pair'] ||
    values.run ||
    values.config ||
    values.project ||
    values.json ||
    values['edit-line'] ||
    values['reopen-helper'] ||
    values['helper-file'] ||
    values['edit-helper'] ||
    values['page-object'] ||
    values['infer-read'] ||
    values['read-helper'] ||
    values['read-args'] ||
    values['read-fields'] ||
    values['read-id']
  )
    throw new Error('These options require explore.');
  const { generate } = require('./generate.js') as typeof import('./generate.js');
  const out = generate(readFileSync(input, 'utf8'), values, console.error);
  if (values.reopen) console.error('Check that reopening the editor never submits a change.');
  const dest = input.replace(/\.(spec|test|e2e)\.[jt]s$/, (suffix) => '.stateprint' + suffix);
  console.error(
    'Review before running: each check needs a fresh disposable record and a directly reopenable URL.',
  );
  console.error(
    'Later steps and assertions are omitted. Only explicitly selected cleanup is retained.',
  );
  if (!values.write) {
    console.log('Matched a two-field pattern. Use --write to create ' + dest);
    return;
  }
  writeFileSync(dest, out, { flag: 'wx', mode: 0o600 });
  console.log(
    'Created ' + dest + '. Review fixtures and cleanup before running with disposable data.',
  );
}
main().catch((error) => {
  console.error('stateprint: ' + (error instanceof Error ? error.message : 'Generation failed.'));
  process.exitCode = 1;
});
