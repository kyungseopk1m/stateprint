#!/usr/bin/env node
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { defaultReadTiming, readOptions, readTiming } from './read-helper.js';
import { specPath, writeSpec } from './spec-file.js';

const help = `Usage: stateprint <command> [options]

  demo                       Try two overlapping edits on a local example
  generate <file.spec.ts>    Preview tests derived from a Playwright spec
  explore <file.spec.ts>     Find edit pairs and optionally run them
  record <loopback-url>      Demonstrate an edit in a local app (needs --run)

Start with a preview
  stateprint generate tests/profile.spec.ts --dry-run
  stateprint explore tests/profile.spec.ts

Use disposable data for record and explore --run. Both can change records.
Run stateprint <command> --help for options or stateprint --version.`;

const specOptions = `  --title <text>    Select one exact test title
  --save <text>     Match part of a save locator or an exact helper name
  --ready <css>     Wait for a visible loaded-state marker in each editor
  --reopen <text>   Click this exact button on each new tab, including reads
  --cleanup <name>  Retain one awaited cleanup helper after the click
  --dry-run         Check eligibility without writing
  -h, --help        Show this help

Verify storage with a read-only helper
  --infer-read            Reuse a supported API assertion after review
  --read-helper <name>    Read stored values (requires --read-fields)
  --read-fields <paths>   Comma-separated result paths in input order
  --read-args <names>     Comma-separated arguments (default page, or none)
  --read-id <path=name>   Match the returned record ID to a setup value
  --read-timeout-ms <ms>  Retry mismatches after each save (default ${defaultReadTiming.timeoutMs})
  --confirm-after-ms <ms> Set both delays (default first ${defaultReadTiming.confirmAfterMs})
  --final-confirm-after-ms <ms>
                          Override the second delay (default ${defaultReadTiming.finalConfirmAfterMs})`;

const generateHelp = `Usage: stateprint generate <file.spec.ts> [options]

Preview independent edit tests without running the source.
Review setup and cleanup before running them against disposable data.

  --write           Create a sibling .stateprint file without replacing any
${specOptions}`;

const exploreHelp = `Usage: stateprint explore <file.spec.ts> [options]

Preview by default. Run one trusted test in one project on disposable data.
Use --title and --project to narrow the selection when needed.
Run project dependencies separately.

Run probes
  --run                   Execute the selected test and probes
  --write                 With --run, keep stale failures with passing controls
  --project <name>        Select one Playwright project
  --config <path>         Use this Playwright configuration
  --json                  Print a machine-readable report
  --runtime               Observe one test first (requires --title and --run)
  --runtime-pair <a,b>    Select two observed input lines
  --dom                   Match inputs to a save request (implies --runtime)

Reuse existing helpers
  --edit-line <n>         Start at this input and repeat earlier setup
  --edit-helper <name>    Split an input helper into separate fields
  --helper-file <path>    Read an imported sibling file with --edit-helper
  --page-object <pair>    Bind a fixture with name=factory or name=new:Class
  --reopen-helper <name>  Repeat an open or show helper on fresh navigation

Select and prepare tests
${specOptions}`;

const exploreOptions = {
  'edit-line': { type: 'string' },
  'helper-file': { type: 'string' },
  'edit-helper': { type: 'string' },
  'page-object': { type: 'string' },
  'reopen-helper': { type: 'string' },
  dom: { type: 'boolean' },
  runtime: { type: 'boolean' },
  'runtime-pair': { type: 'string' },
  run: { type: 'boolean' },
  json: { type: 'boolean' },
  project: { type: 'string' },
  config: { type: 'string' },
} as const;

async function main() {
  if (process.argv.length === 3 && ['-v', '--version'].includes(process.argv[2]!)) {
    console.log(require('../package.json').version);
    return;
  }
  if (process.argv[2] === 'demo') {
    const { demo } = await import('./demo.js');
    return demo(process.argv.slice(3));
  }
  if (process.argv[2] === 'record') {
    const { record } = await import('./record-cli.js');
    return record(process.argv.slice(3));
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ...exploreOptions,
      'read-timeout-ms': { type: 'string' },
      'confirm-after-ms': { type: 'string' },
      'final-confirm-after-ms': { type: 'string' },
      'infer-read': { type: 'boolean' },
      'read-helper': { type: 'string' },
      'read-fields': { type: 'string' },
      'read-args': { type: 'string' },
      'read-id': { type: 'string' },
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
  const [command, input] = positionals;
  const usage = command === 'generate' ? generateHelp : command === 'explore' ? exploreHelp : help;
  if (values.help || !process.argv.slice(2).length) {
    console.log(usage);
    return;
  }
  if ((command !== 'generate' && command !== 'explore') || !input || positionals.length !== 2)
    throw new Error(usage);
  if (values.write && values['dry-run']) throw new Error('Choose --dry-run or --write.');
  const dest = specPath(input);
  if (Object.values(values).some((v) => v === ''))
    throw new Error('Option values cannot be empty.');
  const reader = readOptions(
    values['read-helper'],
    values['read-fields'],
    values['read-args'],
    values['read-id'],
  );
  if (reader && values['infer-read'])
    throw new Error('Choose --infer-read or --read-helper.');
  const storage = reader || values['infer-read'];
  const finalDelay = values['final-confirm-after-ms'];
  if (!storage && (values['read-timeout-ms'] || values['confirm-after-ms'] || finalDelay))
    throw new Error('Storage timing requires --infer-read or --read-helper.');
  const timing = storage
    ? { readTiming: readTiming(values['read-timeout-ms'], values['confirm-after-ms'], finalDelay) }
    : {};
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
      ...timing,
      ...(reader ? { reader } : {}),
      ...values,
      ...(line ? { editLine: Number(line) } : {}),
      ...(helper ? { reopenHelper: helper } : {}),
    });
  }
  if (Object.keys(values).some((key) => Object.hasOwn(exploreOptions, key)))
    throw new Error('These options require explore.');
  const { generate } = require('./generate.js') as typeof import('./generate.js');
  const out = generate(readFileSync(input, 'utf8'), {
    ...values,
    ...timing,
    ...(reader ? { reader } : {}),
    ...(values['infer-read'] ? { inferRead: true } : {}),
  }, console.error);
  if (values.reopen) console.error('Check that reopening the editor never submits a change.');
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
  writeSpec(dest, out);
  console.log(
    'Created ' + dest + '. Review fixtures and cleanup before running with disposable data.',
  );
}
main().catch((error) => {
  console.error('stateprint: ' + (error instanceof Error ? error.message : 'Generation failed.'));
  process.exitCode = 1;
});
