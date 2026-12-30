import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { inspectBackground, wordpressPostLock } from '../../dist/record.js';
import { startProfile } from '../../examples/playwright/profile.mjs';

const fields = {
  action: 'heartbeat', screen_id: 'post', interval: '10', has_focus: 'true',
  'data[wp-refresh-post-lock][post_id]': '42',
  'data[wp-refresh-post-lock][lock]': '1234567890:1',
  _nonce: 'secret1234',
};

async function fixture(t) {
  const server = await startProfile('full');
  t.after(server.close);
  return server.baseURL + '/';
}

test('offers a post lock only for an exact match throughout the observation', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const body = new URLSearchParams(fields).toString();
  const editor = '/wp-admin/post.php?action=edit&post=42';
  const inspect = (posts, path = editor, backgroundForm) => inspectBackground(context, url, 350, {
    backgroundForm,
    open: page => page.evaluate(({ path, posts }) => {
      history.replaceState(null, '', path);
      setTimeout(() => {
        for (const body of posts)
          fetch('/wp-admin/admin-ajax.php', { method: 'POST', body: new URLSearchParams(body) });
      }, 50);
    }, { path, posts }),
  });
  assert.deepEqual(await inspect([]), { writes: 0, candidate: null });
  assert.deepEqual(await inspect([body, body]), { writes: 2, candidate: 'wordpressPostLock' });
  for (const other of [body + '&save=1', body + '&action=heartbeat', body.replace('42', '43'), 'action=save'])
    assert.deepEqual(await inspect([body, other]), { writes: 2, candidate: null });
  for (const suffix of ['&post=42', '&action=save', '1'])
    assert.equal((await inspect([body], editor + suffix)).candidate, null);
  assert.deepEqual(await inspect([body, body + '&save=1'], editor, wordpressPostLock('42')),
    { writes: 2, matched: 1, mismatches: { fields: 1 }, candidate: null });
  await assert.rejects(inspectBackground(context, url, 0), RangeError);
  await assert.rejects(inspectBackground(context, 'https://example.org/', 500), /loopback/);
  assert.equal(context.pages().length, 0);
});

test('inspects without calling edit or read and keeps request data out of JSON', async t => {
  const url = await fixture(t);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'helper.mjs'), `
    export const saveCheck = {};
    export function edit() { throw Error('not an edit'); }
    export function read() { throw Error('not a verification'); }
    export function open(page) {
      return page.evaluate(() => {
        history.replaceState(null, '', '/wp-admin/post.php?post=42&action=edit');
        setTimeout(() => fetch('/wp-admin/admin-ajax.php', {
          method: 'POST', body: new URLSearchParams(${JSON.stringify(fields)})
        }), 50);
      });
    }
  `);
  const run = (...args) => promisify(execFile)(process.execPath, [
    resolve('dist/cli.js'), 'record', url, '--run', '--helpers', 'helper.mjs', '--json',
    '--inspect-background', ...args,
  ], { cwd });
  for (const args of [['0'], ['60001'], ['200', '--write', 'bad.spec.ts'], ['200', '--driver', 'helper.mjs']])
    await assert.rejects(run(...args), { code: 1 });
  const { stdout, stderr } = await run('500');
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { status: 'observed', writes: 1, candidate: 'wordpressPostLock' });
});

test('ignores history state changes but stops when the document reloads', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const report = await inspectBackground(context, url, 400, {
    open: page => page.evaluate(() => {
      setTimeout(() => history.replaceState({ ready: true }, '', location.href), 50);
    }),
  });
  assert.equal(report.writes, 0);
  await assert.rejects(inspectBackground(context, url, 400, {
    open: page => page.evaluate(() => { setTimeout(() => location.reload(), 50); }),
  }), /editor changed/);
  assert.equal(context.pages().length, 0);
});

test('does not claim a read or a match after navigation or interruption', async t => {
  const url = await fixture(t);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const interrupted of [false, true]) {
    writeFileSync(join(cwd, 'helper.mjs'), `
      export const backgroundForm = { path: '/locks', fields: { action: 'heartbeat', id: '1' } };
      export function read() { throw Error('private'); }
      export function open(page) {
        ${interrupted ? "setTimeout(() => process.emit('SIGINT'), 50);" : `
          return page.evaluate(() => { setTimeout(() => history.pushState(null, '', '/private'), 50); });
        `}
      }
    `);
    const error = await promisify(execFile)(process.execPath, [
      resolve('dist/cli.js'), 'record', url, '--run', '--helpers', 'helper.mjs', '--json',
      '--inspect-background', '500',
    ], { cwd }).catch(error => error);
    assert.equal(error.code, interrupted ? 130 : 2);
    assert.deepEqual(JSON.parse(error.stdout), {
      status: interrupted ? 'interrupted' : 'inconclusive',
      stage: 'inspect-background',
      ...(!interrupted && { reason: 'The editor changed during observation.' }),
    });
  }
});

test('validates the rule before opening a page', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  let visits = 0;
  context.on('page', () => visits++);
  await assert.rejects(inspectBackground(context, url, 1000, {
    backgroundForm: { path: '/locks', fields: { action: 'keep', tick: /./g } },
  }), /non-stateful/);
  assert.equal(visits, 0);
});

test('accounts for writes from another frame and origin without exposing the request', async t => {
  const url = await fixture(t);
  const other = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const report = await inspectBackground(context, url, 800, {
    backgroundForm: wordpressPostLock('42'),
    async open(page) {
      await page.evaluate(async ({ fields, other }) => {
        const child = document.createElement('iframe');
        await new Promise(resolve => {
          child.onload = resolve;
          document.body.append(child);
        });
        setTimeout(() => {
          const path = '/wp-admin/admin-ajax.php';
          child.contentWindow.fetch(path, { method: 'POST', body: new URLSearchParams(fields) });
          fetch(new URL(path, other), { method: 'POST', mode: 'no-cors', body: new URLSearchParams(fields) });
        }, 100);
      }, { fields, other });
    },
  });
  assert.deepEqual(report, {
    writes: 2, matched: 0, candidate: null, mismatches: { source: 1, destination: 1 },
  });
});
