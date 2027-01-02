import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { checkSave } from '../../dist/record.js';

async function fixture(t) {
  const original = { id: 3, title: 'first', notes: 'old', parent: null };
  const changes = { title: 'private', notes: 'new', parent: 7 };
  const row = { ...original };
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<span id="album-save">Save</span>');
    }
    requests.push(req.url);
    if (req.url === '/details') Object.assign(row, changes, { parent: row.parent });
    if (req.url === '/disconnect') {
      row.title = changes.title;
      return res.destroy();
    }
    if (req.url === '/move') row.parent = changes.parent;
    if (req.url === '/slow') {
      row.parent = changes.parent;
      setTimeout(() => res.end('{}'), 650);
      return;
    }
    if (req.url === '/title') row.title = changes.title;
    if (req.url === '/fail') res.statusCode = 503;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const driver = {
    read: () => row,
    saveCheck: {
      id: 3,
      effects: { details: { title: changes.title, notes: changes.notes }, move: { parent: 7 } },
      identify(req) {
        const path = new URL(req.url()).pathname;
        if (path === '/lookup') return null;
        if (['/details', '/title', '/skip', '/disconnect'].includes(path)) return 'details';
        if (['/move', '/refuse', '/fail', '/slow'].includes(path)) return 'move';
      },
    },
  };
  async function run(paths, overrides = {}) {
    Object.assign(row, original);
    requests.length = 0;
    const report = await checkSave(context, url, {
      ...driver,
      edit: page => page.evaluate(async paths => {
        for (const path of paths) await fetch(path, { method: 'POST' });
      }, paths),
      ...overrides,
    });
    assert.equal(context.pages().length, 0);
    assert.doesNotMatch(JSON.stringify(report), /private|first|title|parent/);
    return report;
  }
  return { run, driver, row, requests, url, context };
}

test('checks each stored effect once, independent of request order and HTTP success', async t => {
  const { run, requests } = await fixture(t);
  const report = await run(['/lookup', '/refuse', '/details']);
  assert.deepEqual(requests, ['/lookup', '/refuse', '/details']);
  assert.deepEqual(report, {
    status: 'partial-save',
    effects: [
      { status: 'saved', httpStatus: 200, fields: ['saved', 'saved'] },
      { status: 'not-saved', httpStatus: 200, fields: ['unchanged'] },
    ],
  });
  assert.equal((await run(['/details', '/move'])).status, 'saved');
  assert.equal((await run(['/skip', '/move'])).status, 'partial-save');
  assert.equal((await run(['/skip', '/refuse'])).status, 'not-saved');
  assert.equal((await run(['/title', '/move'])).effects[0].status, 'partial-save');
  assert.equal((await run(['/details', '/fail'])).effects[1].httpStatus, 503);
});

test('reports stable observations without attributing a missing request or an unexpected value', async t => {
  const { run, row, requests, driver } = await fixture(t);
  driver.saveCheck.effects.details.title = 'first';
  const read = () => requests.length ? { ...row, notes: 'normalized' } : row;
  assert.deepEqual(await run(['/move'], { read }), {
    status: 'inconclusive', reason: 'MISSING_WRITE', editStarted: true,
    evidence: [
      { request: 'not-observed', httpStatus: null, fields: ['already-matched', 'other'] },
      { request: 'observed', httpStatus: 200, fields: ['target'] },
    ],
  });
  assert.deepEqual(await run(['/skip', '/fail'], { read }), {
    status: 'inconclusive', reason: 'UNEXPECTED_CHANGE', editStarted: true,
    evidence: [
      { request: 'observed', httpStatus: 200, fields: ['already-matched', 'other'] },
      { request: 'observed', httpStatus: 503, fields: ['initial'] },
    ],
  });
  let reads = 0;
  const unstable = () => ++reads === 4 ? { ...row, parent: 7 } : row;
  assert.deepEqual(await run(['/details'], { read: unstable }), {
    status: 'inconclusive', reason: 'UNSTABLE_RESULT', editStarted: true,
  });
});

test('distinguishes a lost response from an unobserved request', async t => {
  const { run, row, requests } = await fixture(t);
  const edit = page => page.evaluate(() => fetch('/disconnect', { method: 'POST' }).catch(() => null));
  assert.deepEqual(await run([], { edit }), {
    status: 'inconclusive', reason: 'MISSING_WRITE', editStarted: true,
    evidence: [
      { request: 'observed', httpStatus: null, fields: ['target', 'initial'] },
      { request: 'not-observed', httpStatus: null, fields: ['initial'] },
    ],
  });
  const read = () => requests.length ? { ...row, id: 4 } : row;
  assert.deepEqual(await run(['/details'], { read }), {
    status: 'inconclusive', reason: 'READ_ID_MISMATCH', editStarted: true,
  });
});

test('stops before a wrong target or a redundant effect and excludes existing matches', async t => {
  const { run, requests, driver } = await fixture(t);
  for (const [read, reason] of [
    [() => ({ id: 4 }), 'READ_ID_MISMATCH'],
    [() => ({}), 'READ_FIELD_MISMATCH'],
    [() => { throw new Error('private'); }, 'READ_FAILED'],
  ]) {
    assert.deepEqual(await run(['/move'], { read }), { status: 'inconclusive', reason, editStarted: false });
    assert.equal(requests.length, 0);
  }
  driver.saveCheck.effects.details.title = 'first';
  const result = await run(['/skip', '/refuse']);
  assert.equal(result.status, 'not-saved');
  assert.deepEqual(result.effects[0].fields, ['already-matched', 'unchanged']);
  driver.saveCheck.effects.details.notes = 'old';
  assert.equal((await run(['/move'])).reason, 'ALREADY_MATCHED');
  assert.equal(requests.length, 0);
});

test('does not guess when the record, write set or observed values change', async t => {
  const { run, row, requests } = await fixture(t);
  assert.equal((await run(['/lookup'])).reason, 'NO_MATCHING_WRITE');
  for (const paths of [['/details', '/details'], ['/move', '/other']])
    assert.equal((await run(paths)).reason, 'UNEXPECTED_WRITE');
  for (const [key, next] of [['id', 4], ['notes', 'other'], ['parent', 8]]) {
    const read = () => requests.length ? { ...row, [key]: next } : row;
    assert.equal((await run(['/details', '/refuse'], { read })).reason,
      key === 'id' ? 'READ_ID_MISMATCH' : 'UNEXPECTED_CHANGE');
  }
  let reads = 0;
  const read = () => ++reads === 4 ? { ...row, parent: 7 } : row;
  assert.equal((await run(['/details', '/refuse'], { read })).reason, 'UNSTABLE_RESULT');
});

test('checks a single edit from a driver without generating a replay', async t => {
  const { url, requests } = await fixture(t);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = includeSecond => `
let saved = false;
export const saveCheck = {
  id: 'private',
  effects: { one: { name: 'after' }, two: { moved: true } },
  identify: request => request.url().endsWith('refuse') ? 'two' : 'one',
};
export const read = () => ({ id: 'private', name: saved ? 'after' : 'before', moved: false });
export async function edit(page) {
  await page.evaluate(async () => {
    if (${includeSecond}) {
      await fetch('/details', {method:'POST'});
      await fetch('/refuse', {method:'POST'});
    } else {
      await fetch('/disconnect', {method:'POST'}).catch(() => null);
    }
  });
  saved = true;
}`;
  writeFileSync(join(cwd, 'driver.mjs'), source(true));
  const cli = (...args) => new Promise(resolveRun => {
    execFile(process.execPath, [resolve('dist/cli.js'), 'record', url, '--run', '--driver', 'driver.mjs', ...args],
      { cwd }, (error, stdout, stderr) => resolveRun({ code: error?.code ?? 0, stdout, stderr }));
  });
  for (const flags of [[], ['--check-save', '--write', 'lost.spec.ts'], ['--check-save', '--resume', 'edit.json']])
    assert.equal((await cli(...flags)).code, 1);
  assert.deepEqual(requests, []);
  const result = await cli('--check-save', '--json');
  assert.equal(result.code, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'partial-save');
  assert.doesNotMatch(result.stdout, /private|after|before|moved/);
  assert.deepEqual(requests, ['/details', '/refuse']);
  const text = await cli('--check-save');
  assert.equal(text.code, 3);
  assert.match(text.stdout, /partial-save.*Effect 1 .*saved.*Effect 2 .*unchanged/s);
  assert.doesNotMatch(text.stdout, /private|after|before|moved/);
  writeFileSync(join(cwd, 'driver.mjs'), source(false));
  const missing = await cli('--check-save');
  assert.equal(missing.code, 2);
  assert.match(missing.stdout, /MISSING_WRITE.*Effect 1 \(no response\): target.*Effect 2 \(request not observed\): initial/s);
  assert.doesNotMatch(missing.stdout, /private|moved|partial-save/);
  writeFileSync(join(cwd, 'driver.mjs'), `
export const saveCheck = {
  id: 3, effects: { one: { name: 'after' }, two: { moved: true } }, identify: () => null,
};
export const read = () => ({ id: 3, name: 'before', moved: false });
export async function edit() { process.emit('SIGINT'); }
`);
  const stopped = await cli('--check-save', '--json');
  assert.equal(stopped.code, 130);
  assert.deepEqual(JSON.parse(stopped.stdout), {
    status: 'interrupted', stage: 'check-save', editStarted: true, readSource: 'helper', left: null,
  });
});

test('keeps the editor open for a delayed second request', async t => {
  const { run, requests } = await fixture(t);
  const result = await run([], {
    edit: async page => {
      await page.evaluate(() => {
        document.querySelector('#album-save').onclick = async () => {
          await (await fetch('/details', { method: 'POST' })).text();
          setTimeout(async () => {
            await fetch('/slow', { method: 'POST' });
            await fetch('/lookup', { method: 'POST' });
          }, 1000);
        };
      });
      await page.locator('#album-save').click();
    },
  });
  assert.equal(result.status, 'saved');
  assert.deepEqual(requests, ['/details', '/slow', '/lookup']);
});

test('reports whether an edit might have run without disclosing the cause', async t => {
  const { run, requests, driver } = await fixture(t);
  const edit = async page => {
    await page.evaluate(() => fetch('/move', { method: 'POST' }));
    throw new Error('private');
  };
  assert.deepEqual(await run([], { edit }), { status: 'inconclusive', reason: 'EDIT_FAILED', editStarted: true });
  assert.equal(requests.length, 1);
  driver.saveCheck.effects.move.title = 'duplicate';
  assert.equal((await run(['/move'])).reason, 'INVALID_SAVE_CHECK');
  assert.equal(requests.length, 0);
});

test('includes a native form navigation and refuses unrelated replay hooks', async t => {
  const { run, requests } = await fixture(t);
  const edit = async page => {
    await page.evaluate(() => {
      const form = document.createElement('form');
      form.action = '/move';
      form.method = 'POST';
      document.body.append(form);
      document.querySelector('#album-save').onclick = async () => {
        await fetch('/details', { method: 'POST' });
        form.requestSubmit();
      };
    });
    await Promise.all([page.waitForURL('**/move'), page.locator('#album-save').click()]);
  };
  assert.equal((await run([], { edit, beforeSave() {} })).reason, 'INCOMPATIBLE_HOOKS');
  assert.deepEqual(requests, []);
  assert.equal((await run([], { edit })).status, 'saved');
  assert.deepEqual(requests, ['/details', '/move']);
});
