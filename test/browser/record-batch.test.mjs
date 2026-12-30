import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { capture, replay } from '../../dist/record.js';
import { startProfile } from '../../examples/playwright/profile.mjs';

async function setup(t, mode = 'full') {
  const server = await startProfile(mode);
  t.after(server.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const read = async (api, url) => (await api.get(new URL('/profile', url).href)).json();
  const edit = async (page) => {
    await page.getByLabel('Name').fill('Ada');
    await page.getByLabel('City').fill('York');
    await page.getByRole('button').click();
    await page.getByText('Profile saved').waitFor();
  };
  return { server, context, read, edit, url: server.baseURL + '/' };
}

function withPreferences(mode = 'first') {
  return async (page) => {
    await page.route('**/preferences*', (route) => route.fulfill({
      status: mode === 'rejected' ? 409 : 200,
      json: { ok: mode !== 'denied' },
    }));
    await page.evaluate((mode) => {
      const button = document.querySelector('button');
      const save = button.onclick;
      const form = new FormData();
      form.set('theme', 'dark');
      const preferences = () => fetch('/preferences?private=query', {
        method: 'POST',
        body: mode === 'multipart' ? form : new URLSearchParams({ theme: mode === 'duplicate' ? 'Ada' : 'dark' }),
      });
      button.onclick = async () => {
        if (mode !== 'last' && mode !== 'missing') await preferences();
        await save();
        if (mode === 'last' || mode === 'third') await preferences();
      };
    }, mode);
  };
}

async function verifyWrites(responses, primary) {
  if (primary !== 1 || responses.length !== 2) return false;
  return (await responses[0].json()).ok && (await responses[1].json()).ok;
}

test('requires storage and a verified group for each save', async (t) => {
  const { context, read, edit, url, server } = await setup(t);
  const open = withPreferences();
  await assert.rejects(capture(context, url, edit, open, undefined, { verifyWrites }), /read helper/);
  const { recording } = await capture(context, url, edit, open, read, { verifyWrites });
  assert.equal(recording.batch.primary, 1);
  assert.doesNotMatch(JSON.stringify(recording), /private|query|theme|dark|preferences/);
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /verifyWrites/);
  assert.equal(server.writes.length, 1);
  await replay(context, recording, 'serial:first', open, read, undefined, { verifyWrites });
  await assert.rejects(replay(context, recording, 'stale:second', open, read, undefined, { verifyWrites }),
    { code: 'OVERWRITTEN', confirmed: true });
});

for (const mode of ['rejected', 'denied', 'third', 'last', 'duplicate']) {
  test('stops when a companion write changes: ' + mode, async (t) => {
    const { context, read, edit, url } = await setup(t);
    const { recording } = await capture(context, url, edit, withPreferences(), read, { verifyWrites });
    await assert.rejects(
      replay(context, recording, 'stale:first', withPreferences(mode), read, undefined, { verifyWrites }),
      /verify all writes|unexpected write/,
    );
  });
}

test('can check the primary first and preserve a patch', async (t) => {
  const { context, read, edit, url } = await setup(t, 'save');
  const open = withPreferences('last');
  const check = (responses, primary) => primary === 0 && responses.length === 2;
  const { recording } = await capture(context, url, edit, open, read, { verifyWrites: check });
  await replay(context, recording, 'stale:first', open, read, undefined, { verifyWrites: check });
});

for (const mode of ['denied', 'duplicate', 'multipart']) {
  test('rejects an unverified group during recording: ' + mode, async (t) => {
    const { context, read, edit, url } = await setup(t);
    await assert.rejects(
      capture(context, url, edit, withPreferences(mode), read, { verifyWrites }),
      /verify all writes|primary write|multipart/,
    );
  });
}

test('runs the recorded preparation before replay and stops if it starts a write', async (t) => {
  const { context, read, edit, url, server } = await setup(t);
  const open = withPreferences();
  const hooks = { verifyWrites, beforeSave: async (page) => {
    await page.evaluate(() => fetch('/preferences', { method: 'POST' }).then(() => {}));
  } };
  const { recording } = await capture(context, url, edit, open, read, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', open, read, undefined, { verifyWrites }),
    /beforeSave/);
  await assert.rejects(replay(context, recording, 'serial:first', open, read, undefined, hooks),
    /Unexpected write/);
  assert.equal(server.writes.length, 1);
});

test('uses the same save checks in the generated spec', async (t) => {
  const server = await startProfile('full');
  t.after(server.close);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'driver.mjs'), `
    ${withPreferences}
    export const open = withPreferences();
    export ${verifyWrites}
    export async function beforeSave(page) { await page.keyboard.press('Tab'); }
    export async function read(api, url) { return (await api.get(url + 'profile')).json(); }
    export async function edit(page) {
      await page.getByLabel('Name').fill('Ada');
      await page.getByLabel('City').fill('York');
      await page.getByRole('button').click();
    }
  `);
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, timeout: 90000 }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
  const result = await run(resolve('dist/cli.js'), 'record', server.baseURL, '--run',
    '--driver', 'driver.mjs', '--write', 'lost.spec.ts', '--json');
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).writesPerSave, 2);
  const spec = readFileSync(join(cwd, 'lost.spec.ts'), 'utf8');
  assert.match(spec, /verifyWrites, beforeSave/);
  assert.doesNotMatch(spec, /private|query|preferences|theme|dark/);
  const replayed = await run(resolve('node_modules/playwright/cli.js'), 'test',
    'lost.spec.ts', '--workers=1', '--reporter=json');
  assert.equal(replayed.code, 1, replayed.stderr);
  const report = JSON.parse(replayed.stdout);
  assert.equal(report.stats.unexpected, 2);
  for (const entry of report.suites[0].specs)
    assert.match(entry.tests[0].results[0].error.message, /OVERWRITTEN/);
});

test('reports a conflict on the primary write of a group', async (t) => {
  const { context, read, edit, url } = await setup(t, 'conflict');
  const open = withPreferences();
  const { recording } = await capture(context, url, edit, open, read, { verifyWrites });
  await assert.rejects(replay(context, recording, 'stale:first', open, read, undefined, { verifyWrites }),
    { status: 412, phase: 'second-save' });
});

test('reports a missing companion after a primary write', async (t) => {
  const { context, read, edit, url } = await setup(t);
  const hooks = { verifyWrites: () => true };
  const { recording } = await capture(context, url, edit, withPreferences('last'), read, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', withPreferences('missing'), read,
    undefined, hooks), /Missing a recorded write/);
});
