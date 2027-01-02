import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectPlaywright } from '../dist/record-runner.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const playwright = dirname(fileURLToPath(import.meta.resolve('playwright/package.json')));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'stateprint-runner-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const modules = join(cwd, 'node_modules');
  mkdirSync(modules);
  const spec = join(cwd, 'lost.spec.ts');
  const run = (...args) => spawnSync(process.execPath, [join(root, 'dist/cli.js'), ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });
  return { cwd, modules, spec, run };
}

test('reports the installed CLI version without loading project dependencies', t => {
  const { run } = fixture(t);
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  for (const option of ['--version', '-v']) {
    const result = run(option);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), version);
  }
});

test('checks imports from the spec directory before loading a driver', t => {
  const { cwd, modules, spec, run } = fixture(t);
  const driver = join(cwd, 'edit.mjs');
  writeFileSync(driver, "import { writeFileSync } from 'node:fs'; writeFileSync('started', 'yes');");
  const invoke = () => run('record', 'http://localhost', '--run', '--driver', driver, '--write', spec);
  const absent = invoke();
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /Install stateprint/);
  symlinkSync(root, join(modules, 'stateprint'), 'junction');
  const missing = invoke();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Install @playwright\/test or playwright/);
  assert.equal(existsSync(join(cwd, 'started')), false);
  assert.equal(existsSync(spec), false);
});

test('uses the runner visible to the spec and its own browser dependency', t => {
  const { cwd, modules, spec } = fixture(t);
  symlinkSync(root, join(modules, 'stateprint'), 'junction');
  const scoped = join(modules, '@playwright/test');
  mkdirSync(join(scoped, 'node_modules'), { recursive: true });
  writeFileSync(join(scoped, 'package.json'), '{"main":"index.js"}');
  writeFileSync(join(scoped, 'index.js'), "throw Error('Unexpected runner import');");
  symlinkSync(playwright, join(scoped, 'node_modules/playwright'), 'junction');
  assert.equal(projectPlaywright('record', spec).runner, '@playwright/test');
  symlinkSync(playwright, join(modules, 'playwright'), 'junction');
  assert.equal(projectPlaywright('record', spec).runner, '@playwright/test');
  const nested = join(cwd, 'child/node_modules');
  mkdirSync(nested, { recursive: true });
  symlinkSync(playwright, join(nested, 'playwright'), 'junction');
  assert.equal(projectPlaywright('record', join(cwd, 'child/tests/demo.spec.ts')).runner, 'playwright/test');
});
