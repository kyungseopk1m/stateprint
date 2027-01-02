import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const playwright = fileURLToPath(
  new URL('./cli.js', import.meta.resolve('playwright/package.json')),
);

test('explore compares isolated orders and emits only observed stale failures', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, 'playwright.config.mjs');
  writeFileSync(config, 'export default { projects: [{ name: "one" }, { name: "two" }] };');
  const run = (...args) =>
    spawnSync(process.execPath, args, {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
    });
  function check(mode, code, extra = '') {
    const input = mode + '.spec.js';
    let source = `import { test, expect } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server;
      test.beforeEach(async () => { server = await startProfile('${mode}'); });
      test.afterEach(async () => { server.close(); });
      test('private test title', async ({ page }) => {
        console.log('private-output');
        await page.goto(server.baseURL + '/${mode === 'full' ? '?full' : ''}');
        await page.getByLabel('Name').fill('private-name');
        await page.getByLabel('City').fill('private-city');
        await page.getByRole('button', {name:'Save'}).click();
        await expect(page.getByRole('status')).toHaveText('Profile saved');
        ${extra}
      });`;
    if (mode === 'full') {
      source =
        source
          .replace("test('private", "test.describe.serial('editor', () => { test('private")
          .replace(
            "await page.getByLabel('Name')",
            `await page.getByLabel('Name').fill('invalid');
        await page.reload();
        await page.getByLabel('Name')`,
          ) + '});';
    }
    if (mode === 'patch') {
      source = source
        .replace(
          'let server;',
          `let server;
        async function openProfile(page) {
          await page.locator('body').evaluate(el => el.setAttribute('data-editor', 'yes'));
        }`,
        )
        .replace(
          "await page.getByLabel('Name')",
          `await openProfile(page);
        const editor = page.locator('body[data-editor]');
        await editor.getByLabel('Name')`,
        )
        .replace("await page.getByLabel('City')", "await editor.getByLabel('City')")
        .replace("await page.getByRole('button'", "await editor.getByRole('button'");
    }
    writeFileSync(join(cwd, input), source);
    const args = [cli, 'explore', input, '--run', '--json', '--write'];
    if (mode === 'patch') args.push('--reopen-helper', 'openProfile');
    if (mode === 'full') {
      const line =
        source.split('\n').findIndex((text) => text.includes("fill('private-name')")) + 1;
      args.push('--edit-line', String(line));
      const ambiguous = run(...args);
      assert.equal(ambiguous.status, 2);
      assert.equal(JSON.parse(ambiguous.stdout).baseline, 'not-run');
    }
    const result = run(...args, '--project', 'one');
    assert.equal(result.status, code, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout + result.stderr, /private/);
    assert.equal(readFileSync(join(cwd, input), 'utf8'), source);
    const report = JSON.parse(result.stdout);
    assert.equal(report.baseline, extra ? 'inconclusive' : 'passed');
    return report.results[0];
  }
  const full = check('full', 3);
  assert.equal(full.file, 'full.1-2.stateprint.spec.js');
  assert.deepEqual(
    full.orders.map((o) => [o.serial, o.stale]),
    [
      ['preserved', 'overwritten'],
      ['preserved', 'overwritten'],
    ],
  );
  const reproduced = run(
    playwright,
    'test',
    full.file,
    '--project=one',
    '--reporter=json',
    '--workers=1',
  );
  assert.equal(reproduced.status, 1);
  const report = JSON.parse(reproduced.stdout);
  assert.equal(report.stats.unexpected, 2);
  const failures = report.suites[0].suites[0].specs;
  assert.equal(failures.length, 2);
  for (const spec of failures) assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);

  assert.ok(check('patch', 0).orders.every((o) => o.stale === 'preserved'));
  assert.ok(check('reject', 2).orders.every((o) => o.stale === 'not-run'));
  assert.equal(check('broken', 2, "throw new Error('private failure');"), undefined);
  assert.deepEqual(
    readdirSync(cwd).filter((name) => name.includes('.stateprint.')),
    [full.file],
  );
});

test('explore checks generated file discovery before running the original', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = `import {test,expect} from 'playwright/test';
  test('edit', async ({page})=>{
    await page.goto('/edit');
    await page.getByLabel('Name').fill('Sam');
    await page.getByLabel('City').fill('Paris');
    await page.getByText('Save').click();
  });`;
  const file = 'item.e2e.spec.js';
  writeFileSync(join(cwd, file), source);
  writeFileSync(
    join(cwd, 'playwright.config.mjs'),
    "export default {testMatch:'**/*.e2e.spec.js'};",
  );
  function run(stage) {
    const result = spawnSync(process.execPath, [cli, 'explore', file, '--run', '--json'], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.status, 2, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.baseline, 'not-run');
    assert.deepEqual(report.issues, [{ stage, reason: 'RUNNER_FAILED' }]);
  }
  run('list-derived');
  writeFileSync(join(cwd, file), "import './missing.js';\n" + source);
  run('list');
});

test('a stale form snapshot cannot replace the selected API read', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) =>
    spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120000 });
  const check = (name, query, options, code) => {
    const file = name + '.spec.js';
    writeFileSync(
      join(cwd, file),
      `import { test, expect } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server;
      let delayed, firstReadAt;
      test.beforeEach(async () => {
        firstReadAt = undefined;
        server = await startProfile();
      });
      test.afterEach(async () => { server.close(); });
      async function getProfile(request, url) {
        if ('${name}' === 'unavailable') throw new Error('private endpoint details');
        const response = await request.get(url + '/profile');
        expect(response.ok()).toBe(true);
        const data = await response.json();
        if ('${name}' === 'lost' && server.writes.length === 2) {
          firstReadAt ??= performance.now();
          if (performance.now() - firstReadAt < 350)
            return { id: 'same', data: { ...data, name: 'Sam' } };
        }
        if (delayed) {
          expect(data).toEqual({ name: 'Sam', city: 'Oslo' });
          const snapshot = delayed;
          delayed = undefined;
          await new Promise(resolve => setTimeout(resolve, 2600));
          return { id: 'same', data: snapshot };
        }
        return { id: 'same', data };
      }
      async function saveProfile(page) {
        if ('${name}' === 'transient' && server.writes.length === 1) {
          const name = await page.getByLabel('Name').inputValue();
          const city = await page.getByLabel('City').inputValue();
          if (name === 'Lee' || city === 'London') delayed = { name, city };
        }
        await page.getByRole('button',{name:'Save'}).click();
        await expect(page.getByRole('status')).toHaveText('Profile saved');
      }
      test('edit', async ({ page, request }) => {
        const id = '${name === 'wrong' ? 'different' : 'same'}';
        await page.context().addInitScript(() => {
          window.addEventListener('DOMContentLoaded', () => {
            const cached = localStorage.getItem('draft');
            const inputs = [...document.querySelectorAll('input')];
            if (cached) inputs.forEach((field,i) => field.value=JSON.parse(cached)[i]);
            document.querySelector('button').addEventListener('click', () =>
              localStorage.setItem('draft', JSON.stringify(inputs.map(field=>field.value))));
          });
        });
        await page.goto(server.baseURL + '/${query}');
        await page.getByLabel('Name').fill('Sam');
        await page.getByLabel('City').fill('Oslo');
        await saveProfile(page);
        ${['ui', 'merged', 'lost'].includes(name) ? `
          expect(await getProfile(request, server.baseURL)).toMatchObject({
            id, data: { city: 'Oslo', name: 'Sam' }
          });
        ` : ''}
      });`,
    );
    const result = run(
      cli,
      'explore',
      file,
      '--save',
      'saveProfile',
      '--run',
      '--write',
      '--json',
      ...options,
    );
    assert.equal(result.status, code, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private endpoint details/);
    return JSON.parse(result.stdout);
  };
  const args = [
    '--read-helper',
    'getProfile',
    '--read-args',
    'request,server.baseURL',
    '--read-fields',
    'data.name,data.city',
    '--read-id',
    'id=id',
  ];
  const ui = check('ui', '', [], 3);
  assert.equal(ui.readSource, 'editor');
  const editorSpec = readFileSync(join(cwd, ui.results[0].file), 'utf8');
  assert.doesNotMatch(editorSpec, /finalConfirmAfterMs/);
  assert.match(editorSpec, /timeoutMs: 2500,\s+confirmAfterMs: 150,/);
  assert.equal(ui.candidates[0].readHint.helper, 'getProfile');
  const merged = check('merged', '', ['--infer-read'], 0);
  assert.equal(merged.readSource, 'helper');
  assert.ok(merged.results[0].orders.every((o) => o.stale === 'preserved'));
  const wrong = check('wrong', '', args, 2);
  assert.deepEqual(
    wrong.issues.map((i) => i.reason),
    ['READ_ID_MISMATCH', 'READ_ID_MISMATCH'],
  );
  assert.ok(wrong.results[0].orders.every((o) => o.stale === 'not-run'));
  const failed = check('unavailable', '', args, 2);
  assert.deepEqual(
    failed.issues.map((i) => i.reason),
    ['READ_FAILED', 'READ_FAILED'],
  );
  const missing = check(
    'missing',
    '',
    args.map((a) => a.replace('data.city', 'data.other')),
    2,
  );
  assert.deepEqual(
    missing.issues.map((i) => i.reason),
    ['READ_FIELD_MISMATCH', 'READ_FIELD_MISMATCH'],
  );
  const transient = check('transient', '', args, 2);
  assert.deepEqual(
    transient.issues.map((i) => i.reason),
    ['UNSTABLE_RESULT', 'UNSTABLE_RESULT'],
  );
  assert.ok(transient.results[0].orders.every((o) => o.stale === 'inconclusive'));
  const lost = check('lost', '?full', [
    '--infer-read', '--confirm-after-ms', '100', '--final-confirm-after-ms', '550', '--read-timeout-ms', '1200',
  ], 3);
  assert.deepEqual(lost.readTiming, { timeoutMs: 1200, confirmAfterMs: 100, finalConfirmAfterMs: 550 });
  const regression = readFileSync(join(cwd, lost.results[0].file), 'utf8');
  assert.match(regression, /timeoutMs: 1200,\s+confirmAfterMs: 100,\s+finalConfirmAfterMs: 550,/);
  assert.deepEqual(
    readdirSync(cwd)
      .filter((f) => f.includes('.stateprint.'))
      .sort(),
    ['lost.1-2.stateprint.spec.js', 'ui.1-2.stateprint.spec.js'],
  );
  const again = run(playwright, 'test', lost.results[0].file, '--workers=1', '--reporter=json');
  assert.equal(again.status, 1);
  const failures = JSON.parse(again.stdout).suites[0].specs;
  assert.equal(failures.length, 2);
  const phases = failures.map((spec) => spec.tests[0].results[0].error.message);
  assert.ok(phases.some((message) => message.includes('OVERWRITTEN (persisted)')));
  assert.ok(phases.some((message) => message.includes('OVERWRITTEN (confirmation)')));
  // A separate package boundary prevents Node from resolving the checkout itself.
  writeFileSync(join(cwd, 'package.json'), '{"name":"older-consumer","private":true}');
  const local = join(cwd, 'node_modules', 'stateprint');
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, 'index.js'), 'exports.stateprint = { concurrentEdit() {} };');
  const old = check('old', '', args, 2);
  assert.deepEqual(
    old.issues.map((i) => i.reason),
    ['MISSING_STATEPRINT', 'MISSING_STATEPRINT'],
  );

  writeFileSync(
    join(local, 'index.js'),
    `exports.storedPairReader = () => () => ({});
    exports.stateprint = {
      concurrentEdit() {
        throw new TypeError('Expected only these keys: scenario, open, inspect, read, first, second, close, timeoutMs, intervalMs, confirmAfterMs.');
      },
    };`,
  );
  const outdated = check('outdated', '', args, 2);
  assert.deepEqual(outdated.issues.map(i => i.reason), ['MISSING_STATEPRINT', 'MISSING_STATEPRINT']);
  assert.ok(outdated.results[0].orders.every(o => o.stale === 'not-run'));

  writeFileSync(
    join(local, 'index.js'),
    `class ConcurrentEditError extends Error {}
    exports.ConcurrentEditError = ConcurrentEditError;
    exports.stateprint = {
      concurrentEdit({ scenario, first, second }) {
        if (scenario.startsWith('serial:')) return;
        const field = scenario.endsWith(':first') ? first.field : second.field;
        throw Object.assign(new ConcurrentEditError(), {
          code: 'OVERWRITTEN', fields: [field], phase: 'persisted',
        });
      },
    };`,
  );
  const legacy = check('legacy', '', [], 2);
  assert.deepEqual(
    legacy.issues.map((i) => i.reason),
    ['UNCONFIRMED_OVERWRITE', 'UNCONFIRMED_OVERWRITE'],
  );
  assert.equal(legacy.results[0].file, undefined);
  assert.ok(!readdirSync(cwd).some((file) => file.startsWith('legacy.1-2.stateprint.')));
});
