import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

test('the offline playground compares guarded and unguarded saves', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'stateprint-demo-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const build = fileURLToPath(new URL('../../examples/playground/build.mjs', import.meta.url));
  const log = execFileSync(process.execPath, [build], { cwd, encoding: 'utf8' });
  assert.match(log, /Full form.*Sam, London.*Saved field\s+PASS/);
  assert.match(log, /Full form.*Sam, London.*All fields\s+UNEXPECTED_CHANGE/);
  assert.match(log, /Name only.*Sam, Paris.*All fields\s+PASS/);
  assert.match(log, /Lost write.*Lee, Paris.*All fields\s+NOT_SAVED/);
  const url = pathToFileURL(join(cwd, 'stateprint-demo.html')).href;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(5000);
  const requests = [];
  const errors = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url);

  const guard = page.getByRole('checkbox', { name: 'Check other fields' });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const name = page.getByLabel('New name');
  const output = page.locator('#output');
  const code = page.locator('#code');
  const city = page.locator('tbody tr').filter({ hasText: 'city' }).locator('td');
  assert.equal(await guard.isChecked(), true);
  assert.equal(await code.textContent(), 'UNEXPECTED_CHANGE');
  assert.deepEqual(await city.allTextContents(), ['city', 'Paris', 'London', 'Overwritten']);

  await guard.uncheck();
  assert.equal(await code.textContent(), 'PASS');
  assert.deepEqual(await city.allTextContents(), ['city', 'Paris', 'London', 'Not checked']);
  assert.doesNotMatch(await output.textContent(), /unchanged/);
  await button('JSON report').click();
  assert.deepEqual(JSON.parse(await output.textContent()).report.changed, []);
  await guard.check();
  const result = JSON.parse(await output.textContent());
  assert.equal(result.code, 'UNEXPECTED_CHANGE');
  assert.deepEqual(result.report.changed, ['city']);

  await button('Name only').click();
  assert.equal(await code.textContent(), 'PASS');
  assert.equal(await city.nth(2).textContent(), 'Paris');
  await button('Lost write').click();
  assert.equal(await code.textContent(), 'NOT_SAVED');
  assert.deepEqual(JSON.parse(await output.textContent()).report.mismatched, ['name']);

  await name.fill('Lee');
  await button('Save profile').click();
  assert.equal(await code.textContent(), 'ALREADY_MATCHED');
  assert.equal(JSON.parse(await output.textContent()).report.attempts, 0);
  assert.equal(await page.locator('#message').textContent(), 'Skipped');

  await page.setViewportSize({ width: 320, height: 700 });
  const bar = page.locator('#result .bar');
  assert.ok(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth));
  assert.equal(await page.locator('.brand svg').getAttribute('aria-hidden'), 'true');
  await button('Test code').click();
  const literal = '<b>Sam</b>';
  await name.fill(literal);
  await button('Name only').click();
  assert.equal(await page.locator('tbody tr').first().locator('td').nth(2).textContent(), literal);
  assert.ok((await output.textContent()).includes(literal));
  assert.equal(await page.locator('tbody b, #output b').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await guard.uncheck();
  await button('Reset').click();
  assert.equal(await guard.isChecked(), true);
  assert.equal(await name.inputValue(), 'Sam');
  assert.equal(await code.textContent(), 'UNEXPECTED_CHANGE');
  assert.match(await output.textContent(), /unchanged/);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, [url]);
});
