import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    const source = `import { test, expect } from 'playwright/test';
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
    writeFileSync(join(cwd, input), source);
    const args = [cli, 'explore', input, '--run', '--json', '--write'];
    if (mode === 'full') {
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
  for (const spec of report.suites[0].specs)
    assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);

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
