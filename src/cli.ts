#!/usr/bin/env node
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const help = `Usage: stateprint generate <file.spec.ts> [options]

Check for two independent text or checkbox edits before the first save.
The default is a dry run. The source spec is never run or overwritten.

  --title <text>    Select one exact test title
  --save <text>     Match a substring in the save locator or an exact helper name
  --ready <css>     Wait for a visible loaded-state marker in each editor
  --reopen <text>   Click this exact button on each new tab, including reads
  --cleanup <name>  Retain one awaited cleanup helper after the click
  --dry-run         Check eligibility without writing
  --write           Create a sibling .stateprint.spec file
  --help            Show this help

Use only trusted specs with disposable data. Review generated tests before running.`;

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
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
  if (command !== 'generate' || !input || positionals.length !== 2) throw new Error(help);
  if (values.write && values['dry-run']) throw new Error('Choose --dry-run or --write.');
  if (!/\.(spec|test)\.[jt]s$/.test(input) || /\.stateprint\.(spec|test)\.[jt]s$/.test(input))
    throw new Error('Expected a .spec.ts, .test.ts, .spec.js or .test.js file.');
  if (Object.values(values).some((v) => v === ''))
    throw new Error('Option values cannot be empty.');
  const { generate } = require('./generate.js') as typeof import('./generate.js');
  const out = generate(readFileSync(input, 'utf8'), values, console.error);
  if (values.reopen) console.error('Check that reopening the editor never submits a change.');
  const dest = input.replace(/\.(spec|test)\.[jt]s$/, (suffix) => '.stateprint' + suffix);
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
try {
  main();
} catch (error) {
  console.error('stateprint: ' + (error instanceof Error ? error.message : 'Generation failed.'));
  process.exitCode = 1;
}
