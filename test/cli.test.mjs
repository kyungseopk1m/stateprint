import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../dist/generate.js';

const source = `import { test, expect } from '@playwright/test';
test('edit', async ({ page }) => {
  await page.goto('/profile');
  const city = page.getByLabel('City');
  await page.locator('#name').fill('Sam');
  await city.fill('Oslo');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(city).toHaveValue('Oslo');
  await removeFixture();
});`;

test('generate only parses, defaults to preview and refuses overwrites', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'people.spec.ts');
  const out = join(dir, 'people.stateprint.spec.ts');
  const input = "throw new Error('Do not execute the source');\n" + source;
  writeFileSync(file, input);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'generate', file, ...args], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  assert.equal(existsSync(out), false);
  assert.equal(run('--dry-run', '--write').status, 1);
  assert.equal(existsSync(out), false);
  const saved = run('--write', '--cleanup', 'removeFixture');
  assert.equal(saved.status, 0, saved.stderr);
  const code = readFileSync(out, 'utf8');
  assert.match(code, /finally \{\s*await removeFixture\(\);/);
  assert.doesNotMatch(code, /toHaveValue/);
  assert.equal(run('--write').status, 1);
  assert.equal(readFileSync(out, 'utf8'), code);
  assert.equal(readFileSync(file, 'utf8'), input);
});

test('selects one title and resolves direct page selectors and a custom button', () => {
  const spec =
    source
      .replace("page.locator('#name').fill(", "page.fill('#name', ")
      .replace("page.getByRole('button', { name: 'Save' }).click()", "page.click('#commit')") +
    "\ntest('other', async ({ page }) => { await page.goto('/other'); });";
  assert.throws(() => generate(spec, {}), /title/);
  const code = generate(spec, { title: 'edit', save: '#commit' });
  assert.match(code, /page\.locator\('#name'\)/);
  assert.doesNotMatch(code, /'other'|removeFixture/);
});

test('rejects unsupported input rather than guessing', () => {
  for (const invalid of [
    source + source,
    source.replace('#name', '#password'),
    source.replace('Save', 'Cancel'),
    source.replace('await city.fill', "await page.locator('#name').fill"),
    source.replace('await city.fill', 'await page.waitForTimeout(1); await city.fill'),
    source.replace("'Sam'", 'getValue()'),
    source.replace('async ({ page })', 'async ({ form })'),
    source.replace("test('edit'", "test.only('edit'"),
    source.slice(0, -5),
  ])
    assert.throws(() => generate(invalid, {}));
  assert.throws(() => generate(source, { cleanup: 'unknown' }), /cleanup/);
});

test('declines common credential, creation, modal and per-page setup patterns', () => {
  for (const spec of [
    source.replace('City', 'API key'),
    source.replace('#name', '#pwd'),
    source.replace('#name', '#pin'),
    source.replace('/profile', '/profile/new'),
    source.replace('const city', "await page.getByText('Edit').click(); const city"),
    source.replace('const city', "await page.route('**', mock); const city"),
    source.replace('const city', 'const v = process.env.ADMIN_PASSWORD; const city').replace("'Sam'", 'v'),
    source + "\nadminTest('unrelated', async () => {});",
  ]) assert.throws(() => generate(spec, {}));
  assert.throws(() => generate(source.replace('removeFixture()', 'removeFixture(later)'), {
    cleanup: 'removeFixture',
  }), /Cleanup arguments/);
});
