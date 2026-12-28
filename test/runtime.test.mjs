import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generate, syntax } from '../dist/generate.js';
import { runtimePlan } from '../dist/runtime.js';

const text = `import {test, expect} from 'playwright/test';
import {test as mailTest} from './fixture';
test('edit',async ({page})=>{
 await page.goto('/one');
 await page.getByLabel('Display').fill('Old');
 await page.getByLabel('Name').fill('A');
 await page.getByLabel('City').fill('B');
 await page.getByLabel('Display').fill('New');
 await saveProfile(page);
});
mailTest('extra',async ({page})=>{});`;
const trace = { fields: [8, 6, 7], external: true, save: 22 };
function plan(source = text, record = trace, pair = '6,7') {
  const { ts, file } = syntax(source);
  return runtimePlan(ts, file, 3, record, pair);
}
test('binds the last observed write, retains source coordinates and removes sibling tests', () => {
  const selected = plan();
  assert.equal(selected.helper, 'saveProfile');
  const code = generate(
    selected.source,
    { explore: true, title: 'edit', save: selected.helper },
    undefined,
    undefined,
    (lines) => assert.deepEqual(lines, [6, 7]),
  );
  assert.doesNotMatch(code, /Display|extra/);
  assert.match(code, /await saveProfile\(page\)/);
  assert.match(plan(text, trace, '6,8').source, /New/);
  assert.doesNotMatch(plan(text, trace, '6,8').source, /Old/);
});
test('rejects ambiguous or unobserved fields, intermediate writes and different save sites', () => {
  for (const pair of ['6,6', '5,6', '6,11']) assert.throws(() => plan(text, trace, pair));
  assert.throws(() => plan(text, { ...trace, fields: [6, 6] }));
  assert.throws(() => plan(text, { ...trace, external: false }));
  assert.throws(() => plan(text.replace('saveProfile', 'deleteProfile')));
  assert.throws(() =>
    plan(
      text.replace("await page.getByLabel('City').fill('B');", 'await upload();'),
      { ...trace, fields: [6, 8] },
      '6,8',
    ),
  );
});
test('runtime needs explicit execution, one title and a valid optional pair', () => {
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (const flags of [
    ['--runtime'],
    ['--runtime', '--run'],
    ['--runtime-pair', '1,2'],
    ['--runtime', '--run', '--title', 'edit', '--runtime-pair', 'a,b'],
  ]) {
    const r = spawnSync(process.execPath, [cli, 'explore', 'missing.spec.ts', ...flags], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--runtime/);
  }
});

test('maps a multiline chain to the action line', () => {
  const src = text.replace("page.getByLabel('Name').fill", "page\n.getByLabel('Name')\n.fill");
  const selected = plan(src, { ...trace, fields: [10, 8, 9] }, '8,9');
  generate(
    selected.source,
    { runtime: true, explore: true, title: 'edit', save: selected.helper },
    undefined,
    undefined,
    (lines) => assert.deepEqual(lines, [8, 9]),
  );
});
test('checks existing output before loading the original', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const cwd = mkdtempSync(join(tmpdir(), 'runtime-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'x.spec.ts'), text);
  writeFileSync(join(cwd, 'x.1-2.stateprint.spec.ts'), 'existing');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const r = spawnSync(
    process.execPath,
    [cli, 'explore', 'x.spec.ts', '--runtime', '--run', '--write', '--title', 'edit'],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already exists/);
});
