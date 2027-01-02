import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { inspectForm } from '../../dist/record.js';
import { startProfile } from '../../examples/playwright/profile.mjs';

async function fixture(t) {
  const server = await startProfile('full');
  t.after(server.close);
  return server.baseURL + '/';
}

test('compares enabled hidden IDs in document order for just the selected form', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const inspect = (pages, selector = '#target') => inspectForm(context, url, selector, {
    open: page => page.evaluate(html => { document.body.innerHTML = html; }, pages.shift()),
  });
  const editor = (n, fields = '') => `
    <form id="other"><input type="hidden" name="pk" value="${n}"></form>
    <form id="target">
      <input name="id" value="${n}">
      <input type="hidden" name="nonce" value="${n}">
      <fieldset disabled><input type="hidden" name="userId" value="${n}"></fieldset>
      ${fields}
    </form>`;
  const id = n => `<input type="hidden" name="item[id][]" value="${n}">`;
  const external = n => `<input type="hidden" form="target" name="parentRevId" value="${n}">`;
  assert.deepEqual(await inspect([editor(1), editor(2)]), { hiddenIds: 'none', counts: [0, 0] });
  assert.deepEqual(await inspect([editor(1, id(1)), editor(2, id(1))]), { hiddenIds: 'unchanged', counts: [1, 1] });
  assert.deepEqual(await inspect([editor(1) + external(1), editor(2) + external(2)]),
    { hiddenIds: 'changed', counts: [1, 1] });
  assert.deepEqual(await inspect([editor(1, id(1) + id(2)), editor(2, id(2) + id(1))]),
    { hiddenIds: 'changed', counts: [2, 2] });
  assert.deepEqual(await inspect([editor(1), editor(2, id(1))]), { hiddenIds: 'changed', counts: [0, 1] });
  for (const selector of ['form', 'fieldset', '[', '#missing'])
    await assert.rejects(inspect([editor(1)], selector), /one form/);
  await assert.rejects(inspect([editor(1), '']), /one form/);
  await assert.rejects(inspectForm(context, 'https://example.org/', 'form'), /loopback/);
  await assert.rejects(inspectForm(context, url, 'form', { open() { throw Error('private'); } }),
    { message: 'Could not open the editor for observation.' });
  assert.equal(context.pages().length, 0);
});

test('warns before editing without printing hidden fields or running save helpers', async t => {
  const url = await fixture(t);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'helper.mjs'), `
    let visit = 0;
    export function edit() { throw Error('unexpected edit'); }
    export function read() { throw Error('unexpected read'); }
    export function open(page) {
      return page.evaluate(n => {
        document.body.innerHTML = '<form id="fixed"><input type="hidden" name="id" value="1"></form>' +
          '<form id="rotating"><input type="hidden" name="private_build_id" value="private' + n + '"></form>';
      }, ++visit);
    }
  `);
  const run = (...args) => promisify(execFile)(process.execPath, [
    resolve('dist/cli.js'), 'record', url, '--run', '--helpers', 'helper.mjs', '--json',
    '--inspect-form', ...args,
  ], { cwd });
  for (const args of [['--write', 'bad.spec.ts'], ['--driver', 'helper.mjs'], ['--inspect-background', '100']])
    await assert.rejects(run('#fixed', ...args), { code: 1 });
  const { stdout } = await run('#fixed');
  assert.deepEqual(JSON.parse(stdout), { status: 'observed', hiddenIds: 'unchanged', counts: [1, 1] });
  const warning = await run('#rotating').catch(error => error);
  assert.equal(warning.code, 3);
  assert.equal(warning.stderr, '');
  assert.deepEqual(JSON.parse(warning.stdout), { status: 'observed', hiddenIds: 'changed', counts: [1, 1] });
  const text = await promisify(execFile)(process.execPath, [
    resolve('dist/cli.js'), 'record', url, '--run', '--helpers', 'helper.mjs', '--inspect-form', '#rotating',
  ], { cwd }).catch(error => error);
  assert.equal(text.code, 3);
  assert.match(text.stdout, /Hidden ID fields: changed/);
  assert.doesNotMatch(text.stdout + text.stderr, /private/);
  const missing = await run('form').catch(error => error);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.stdout).status, 'inconclusive');
  writeFileSync(join(cwd, 'helper.mjs'), `
    let visit = 0;
    export async function open(page) {
      if (++visit === 2) process.emit('SIGINT');
      await page.setContent('<form></form>');
    }
  `);
  const interrupted = await run('form').catch(error => error);
  assert.equal(interrupted.code, 130);
  assert.deepEqual(JSON.parse(interrupted.stdout), { status: 'interrupted', stage: 'inspect-form' });
});

test('waits for the rest of a streamed editor opened by a helper', async t => {
  let visits = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/edit') return res.end('Start');
    const id = ++visits;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.write('<form><input name="title">' + ' '.repeat(2048));
    setTimeout(() => res.end(`<input type="hidden" name="form_build_id" value="${id}"></form>`), 500);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const report = await inspectForm(context, url, 'form', {
    async open(page) {
      await page.goto(url + '/edit', { waitUntil: 'commit' });
      await page.locator('[name=title]').waitFor();
    },
  });
  assert.deepEqual(report, { hiddenIds: 'changed', counts: [1, 1] });
});

test('resumes a streamed node form in reverse and carries the node into the regression', async t => {
  let visits = 0;
  let writes = 0;
  let row = { title: 'Title', alias: 'Alias' };
  const server = createServer(async (req, res) => {
    if (req.url === '/stored') return res.end(JSON.stringify(row));
    if (req.url !== '/node/7/edit') return res.end('List');
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      row = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      writes++;
      return res.writeHead(303, { Location: '/' }).end();
    }
    const build = String(++visits).padStart(43, '0');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.write('<form method="post"><input name="title" value="' + row.title + '">' + ' '.repeat(2048));
    setTimeout(() => res.end(`
      <input name="alias" value="${row.alias}">
      <input type="hidden" name="form_id" value="node_page_edit_form">
      <input type="hidden" name="form_build_id" value="form-${build}">
      <button>Save</button></form>`), visits === 1 ? 450 : 10);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'driver.mjs'), `
    export const drupalNodeId = 7;
    export const read = (request, url) => request.get(url + 'stored');
    export async function open(page) {
      await page.goto(new URL('/node/7/edit', page.url()).href, { waitUntil: 'commit' });
      await page.locator('[name=title]').waitFor();
    }
    export async function edit(page) {
      await page.fill('[name=title]', 'Changed');
      await page.fill('[name=alias]', 'Updated');
      await page.click('button');
    }
  `);
  const run = (driver, ...args) => promisify(execFile)(process.execPath, [
    resolve('dist/cli.js'), 'record', url, '--run', '--json', '--driver', driver, ...args,
  ], { cwd, timeout: 90000 }).catch(error => error);
  const save = ['--save-recording', 'node.json'];
  const resume = ['--resume', 'node.json', '--reverse'];
  assert.equal((await run('driver.mjs', ...save, '--reverse')).code, 1);
  const recorded = await run('driver.mjs', ...save);
  assert.equal(JSON.parse(recorded.stdout).status, 'recorded', recorded.stderr);
  writeFileSync(join(cwd, 'other.mjs'), "export * from './driver.mjs'; export const drupalNodeId = 8;");
  const wrong = await run('other.mjs', ...resume);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /recorded Drupal node ID/);
  assert.equal(writes, 1);
  const result = await run('driver.mjs', ...resume, '--write', 'lost.spec.ts');
  assert.equal(result.code, 3, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.resumed, true);
  assert.deepEqual(report.results.map(r => r.scenario), ['serial:second', 'stale:second', 'serial:first', 'stale:first']);
  assert.deepEqual(report.left, ['demonstrated', 'original']);
  const spec = readFileSync(join(cwd, 'lost.spec.ts'), 'utf8');
  assert.match(spec, /open, read, drupalNodeId.*import/);
  assert.match(spec, /undefined, \{ drupalNodeId \}/);
  assert.doesNotMatch(spec, /form-0000/);
  const rerun = await promisify(execFile)(process.execPath, [
    resolve('node_modules/playwright/cli.js'), 'test', 'lost.spec.ts', '--workers=1', '--reporter=json',
  ], { cwd, timeout: 90000 }).catch(error => error);
  assert.equal(rerun.code, 1, rerun.stderr);
  const results = JSON.parse(rerun.stdout);
  assert.equal(results.stats.unexpected, 2);
  for (const entry of results.suites[0].specs)
    assert.match(entry.tests[0].results[0].error.message, /OVERWRITTEN/);
});
