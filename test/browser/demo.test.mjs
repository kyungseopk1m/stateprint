import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = resolve('dist/cli.js');
const playwright = dirname(fileURLToPath(import.meta.resolve('playwright')));

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'stateprint demo '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(playwright, join(cwd, 'node_modules/playwright'), 'junction');
  writeFileSync(join(cwd, 'playwright.config.cjs'), "throw Error('unexpected project config');");
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}');
  writeFileSync(join(cwd, 'tsconfig.json'), '{"extends":"./missing.json"}');
  mkdirSync(join(cwd, 'test-results'));
  const marker = join(cwd, 'test-results', 'keep.txt');
  writeFileSync(marker, 'keep');
  const output = join(cwd, 'summary.json');
  writeFileSync(output, 'original');
  const env = {
    ...process.env,
    PLAYWRIGHT_JSON_OUTPUT_FILE: output,
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
  };
  return async ({ args = [], stop = undefined, missing = false } = {}) => {
    if (missing) env.PLAYWRIGHT_BROWSERS_PATH = join(cwd, 'empty');
    const child = spawn(process.execPath, [cli, 'demo', ...args], { cwd, env, timeout: 160000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stop && stdout.includes(stop)) {
        stop = undefined;
        setTimeout(() => {
          child.kill('SIGINT');
          setTimeout(() => child.kill('SIGINT'), 3);
        }, 1000);
      }
    });
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [code] = await once(child, 'close');
    assert.equal(readFileSync(output, 'utf8'), 'original');
    assert.equal(readFileSync(marker, 'utf8'), 'keep');
    assert.deepEqual(readdirSync(join(cwd, 'test-results')), ['keep.txt']);
    assert.deepEqual(
      readdirSync(cwd).filter((file) => /^(stateprint-demo-|playwright[-_])/.test(file)),
      [],
    );
    assert.ok(!readdirSync(cwd).includes('lost.spec.ts'));
    return { code, stdout, stderr };
  };
}

test('demo reproduces both overwrites and passes the same tests after the fix', async (t) => {
  const { code, stdout, stderr } = await project(t)();
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Saving the city reverted the name from Lee to Ada/);
  assert.match(stdout, /Saving the name reverted the city from Oslo to York/);
  assert.match(stdout, /2 passed/);
  assert.doesNotMatch(stdout, /127\.0\.0\.1|node_modules/);
});

test('demo never accepts an app address or output flags', async (t) => {
  const run = project(t);
  for (const args of [['http://localhost:3000'], ['--write', 'lost.spec.ts']]) {
    const result = await run({ args });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /stateprint demo/);
    assert.equal(result.stdout, '');
  }
  assert.equal((await run({ args: ['--help'] })).code, 0);
});

test('demo explains missing Chromium and cleans up', async (t) => {
  const result = await project(t)({ missing: true });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /playwright install chromium/);
  assert.doesNotMatch(result.stdout, /passed/);
});

for (const stop of ['Recording one profile', 'Trying the generated tests']) {
  test(
    'removes the temporary project on repeated interrupts during ' + stop,
    {
      skip: process.platform === 'win32',
    },
    async (t) => {
      const result = await project(t)({ stop });
      assert.equal(result.code, 130, result.stderr);
      assert.doesNotMatch(result.stdout, /2 passed/);
    },
  );
}
