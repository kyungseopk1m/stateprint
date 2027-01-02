import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { capture, inspectRecording, leftover, matchesWritePlan, replay } from '../../dist/record.js';
import { observeWrites } from '../../dist/record-draft.js';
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
    await page.route('**/preferences*', (route) => route.fulfill(mode.startsWith('redirect') ? {
      status: 302,
      headers: { location: mode === 'redirect-other' ? '/?full' : mode === 'redirect-failed' ? '/missing' : '/' },
    } : {
      status: mode === 'rejected' ? 409 : 200,
      json: { ok: mode !== 'denied' },
    }));
    await page.evaluate((mode) => {
      const button = document.querySelector('button');
      const save = button.onclick;
      const form = new FormData();
      form.set('theme', mode === 'multipart-changed' ? 'light' : 'dark');
      if (mode === 'multipart-file') form.append('file', new Blob(['test']), 'test.txt');
      if (mode === 'multipart-repeat') form.append('theme', 'dark');
      const preferences = () => fetch('/preferences?private=query', {
        method: 'POST',
        body: /^(multipart|redirect)/.test(mode) ? form : new URLSearchParams({ theme: mode === 'duplicate' ? 'Ada' : 'dark' }),
      });
      button.onclick = async () => {
        if (mode !== 'last' && mode !== 'missing') await (await preferences()).text();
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

for (const mode of ['denied', 'duplicate', 'multipart-file', 'multipart-repeat', 'redirect-failed']) {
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

function workspace(t) {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, timeout: 90000 }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
  return { cwd, run };
}

test('uses the same save checks in the generated spec', async (t) => {
  const server = await startProfile('full');
  t.after(server.close);
  const { cwd, run } = workspace(t);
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

function draftDriver(mode = 'first') {
  return `
    ${withPreferences}
    export const open = withPreferences('${mode}');
    let reads = 0;
    export async function read(api, url) {
      if ('${mode}' === 'late' && ++reads === 4) return { name: 'changed', city: 'York' };
      return (await api.get(url + 'profile')).json();
    }
    export async function edit(page) {
      await page.getByLabel('Name').fill('Ada');
      await page.getByLabel('City').fill('York');
      await page.getByRole('button').click();
      await page.getByText('Profile saved').waitFor();
    }
  `;
}

test('drafts a reviewable helper after one save and reuses it after a reset', async (t) => {
  const { cwd, run } = workspace(t);
  const server = await startProfile('full');
  t.after(server.close);
  const file = join(cwd, 'checks.mjs');
  const driver = join(cwd, 'driver.mjs');
  const args = [resolve('dist/cli.js'), 'record', server.baseURL, '--run', '--json', '--driver', 'driver.mjs'];
  const draft = (...extra) => run(...args, '--draft-writes', 'checks.mjs', ...extra);
  for (const source of [
    'export function edit() {}',
    draftDriver() + 'export async function verifyWrites() { return true; }',
  ]) {
    writeFileSync(driver, source);
    const invalid = await draft();
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /read helper and no existing verifyWrites/);
  }
  assert.equal((await draft('--write', 'lost.spec.ts')).code, 1);
  assert.equal(server.writes.length, 0);
  writeFileSync(driver, draftDriver());
  const result = await draft();
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'drafted');
  assert.equal(report.reviewRequired, true);
  assert.equal(report.writesPerSave, 2);
  assert.deepEqual(report.left, ['demonstrated', 'demonstrated']);
  assert.equal(server.writes.length, 1);
  const source = readFileSync(file, 'utf8');
  assert.match(source, /ok=true/);
  assert.doesNotMatch(source + result.stdout, /private|query|theme|dark|preferences|127\.0|York|Ada/);
  assert.equal((await draft()).code, 1);
  assert.equal(readFileSync(file, 'utf8'), source);
  assert.equal(server.writes.length, 1);
  const reset = async () => {
    await fetch(server.baseURL + '/profile', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Lee', city: 'London' }),
    });
  };
  await reset();
  writeFileSync(driver, draftDriver() + "export { verifyWrites } from './checks.mjs';");
  const unreviewed = await run(...args);
  assert.equal(unreviewed.code, 2);
  assert.equal(JSON.parse(unreviewed.stdout).stage, 'record');
  assert.equal(server.writes.length, 3);
  await reset();
  writeFileSync(file, source.replace('  return false;\n}', "  return responses[0].status() === 200;\n}"));
  const checked = await run(...args, '--write', 'lost.spec.ts');
  assert.equal(checked.code, 3, checked.stderr + checked.stdout);
  const replayed = await run(resolve('node_modules/playwright/cli.js'), 'test',
    'lost.spec.ts', '--workers=1', '--reporter=json');
  const reportSpec = JSON.parse(replayed.stdout);
  assert.equal(reportSpec.stats.unexpected, 2);
  for (const entry of reportSpec.suites[0].specs)
    assert.match(entry.tests[0].results[0].error.message, /OVERWRITTEN/);
});

test('does not draft a helper for incomplete or failed saves', async (t) => {
  const { cwd, run } = workspace(t);
  for (const mode of ['missing', 'denied', 'duplicate', 'rejected', 'late']) {
    const server = await startProfile('full');
    t.after(server.close);
    writeFileSync(join(cwd, 'driver.mjs'), draftDriver(mode));
    const result = await run(resolve('dist/cli.js'), 'record', server.baseURL,
      '--run', '--driver', 'driver.mjs', '--draft-writes', 'checks.mjs', '--json');
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).stage, mode === 'late' ? 'verify' : 'record');
    assert.equal(existsSync(join(cwd, 'checks.mjs')), false);
    assert.equal(server.writes.length, 1);
  }
});

test('resumes only a matching reviewed draft and runs its spec without the recording', async (t) => {
  const { cwd, run } = workspace(t);
  const server = await startProfile('full');
  t.after(server.close);
  const driver = join(cwd, 'driver.mjs');
  const file = join(cwd, 'checks.mjs');
  const saved = join(cwd, 'edit.json');
  const args = [resolve('dist/cli.js'), 'record', server.baseURL, '--run', '--driver', 'driver.mjs', '--json'];
  const resume = (...extra) => run(...args, '--resume', 'edit.json', ...extra);
  const hooks = draftDriver() + "export async function beforeSave(page) { await page.keyboard.press('Tab'); }";
  writeFileSync(driver, hooks);
  const result = await run(...args, '--draft-writes', 'checks.mjs', '--save-recording', 'edit.json');
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).recordingWritten, true);
  assert.doesNotMatch(readFileSync(saved, 'utf8'), /private|query|preferences|theme|dark|driver.mjs/);
  assert.doesNotMatch(result.stdout, /Ada|York|London/);
  const inspected = await run(...args, '--inspect-recording', 'edit.json');
  assert.equal(inspected.code, 0, inspected.stdout + inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).status, 'observed');
  assert.equal(server.writes.length, 1);
  assert.match((await resume()).stderr, /reviewed verifyWrites/);
  writeFileSync(driver, hooks.replace('export async function edit(page) {', 'export async function edit(page) { throw Error();') +
    "\nexport { verifyWrites } from './checks.mjs';");
  assert.match((await resume()).stderr, /reviewed verifyWrites/);
  const reviewed = readFileSync(file, 'utf8').replace('plan, undefined', 'plan, ' + verifyWrites);
  writeFileSync(file, reviewed.replace('id: "', 'id: "other'));
  assert.match((await resume()).stderr, /reviewed verifyWrites/);
  assert.equal(server.writes.length, 1);
  writeFileSync(file, reviewed.replace(String(verifyWrites), '() => false'));
  const rejected = await resume();
  assert.equal(rejected.code, 2, rejected.stdout + rejected.stderr);
  assert.match(JSON.parse(rejected.stdout).recovery, /restore the demonstrated state/);
  assert.deepEqual(JSON.parse(rejected.stdout).left, ['original', 'demonstrated']);
  assert.equal(server.writes.length, 2);
  writeFileSync(file, reviewed);
  assert.equal((await resume()).code, 2);
  assert.equal(server.writes.length, 2);
  await fetch(server.baseURL + '/profile', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', city: 'York' }),
  });
  const replayed = await resume('--write', 'lost.spec.ts');
  assert.equal(replayed.code, 3, replayed.stdout + replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).resumed, true);
  assert.equal(server.writes.length, 14);
  rmSync(saved);
  const regression = await run(resolve('node_modules/playwright/cli.js'), 'test',
    'lost.spec.ts', '--workers=1', '--reporter=json');
  assert.equal(regression.code, 1, regression.stderr);
  const report = JSON.parse(regression.stdout);
  assert.equal(report.stats.unexpected, 2);
  for (const entry of report.suites[0].specs)
    assert.match(entry.tests[0].results[0].error.message, /OVERWRITTEN/);
});

test('resumes one write without edit and stops before saving if the starting pair changed', async (t) => {
  const { cwd, run } = workspace(t);
  const server = await startProfile();
  t.after(server.close);
  const driver = join(cwd, 'driver.mjs');
  const saved = join(cwd, 'edit.json');
  const args = [resolve('dist/cli.js'), 'record', server.baseURL, '--run', '--driver', 'driver.mjs', '--json'];
  const save = (...extra) => run(...args, '--save-recording', 'edit.json', ...extra);
  const resume = (...extra) => run(...args, '--resume', 'edit.json', ...extra);
  const read = 'export async function read(api, url) { return (await api.get(url + "profile")).json(); }';
  const edit = draftDriver().slice(draftDriver().indexOf('export async function edit'));
  writeFileSync(driver, edit);
  assert.match((await save()).stderr, /requires read/);
  writeFileSync(driver, read + edit);
  assert.equal((await save('--write', 'lost.spec.ts')).code, 1);
  const result = await save();
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'recorded');
  assert.equal((await save()).code, 1);
  writeFileSync(driver, read);
  const original = readFileSync(saved, 'utf8');
  writeFileSync(saved, original.replace('York', 'private'));
  const changed = await resume();
  assert.match(changed.stderr, /unmodified/);
  assert.doesNotMatch(changed.stderr, /private/);
  writeFileSync(saved, original);
  assert.match((await resume('--ignore-https-errors')).stderr, /same editor/);
  assert.match((await resume('--settle-ms', '600')).stderr, /same editor/);
  assert.match((await run(...args.with(2, server.baseURL + '/other'), '--resume', 'edit.json')).stderr, /same editor/);
  assert.equal(server.writes.length, 1);
  const inspect = (...extra) => run(...args, '--inspect-recording', 'edit.json', ...extra);
  for (const extra of [['--resume', 'edit.json'], ['--reverse'], ['--write', 'lost.spec.ts'], ['--inspect-form', 'form']])
    assert.equal((await inspect(...extra)).code, 1);
  assert.match((await inspect('--settle-ms', '600')).stderr, /same editor/);
  const observed = await inspect('--settle-ms', '350');
  assert.equal(observed.code, 0, observed.stderr);
  assert.deepEqual(JSON.parse(observed.stdout), {
    status: 'observed', editor: ['demonstrated', 'demonstrated'], stored: ['demonstrated', 'demonstrated'],
    agree: [true, true],
  });
  assert.equal(server.writes.length, 1);
  const ok = await resume();
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).status, 'preserved');
  const writes = server.writes.length;
  const reset = await inspect();
  assert.equal(reset.code, 3);
  assert.deepEqual(JSON.parse(reset.stdout), {
    status: 'observed', editor: ['original', 'original'], stored: ['original', 'original'], agree: [true, true],
  });
  assert.equal(readFileSync(saved, 'utf8'), original);
  const stale = await resume();
  assert.equal(stale.code, 2, stale.stderr);
  assert.equal(JSON.parse(stale.stdout).status, 'inconclusive');
  assert.equal(server.writes.length, writes);
});

test('matches multipart text across boundaries and stops before sending a changed field', async (t) => {
  const { context, read, edit, url, server } = await setup(t);
  const hooks = { verifyWrites };
  const open = withPreferences('multipart');
  const { recording } = await capture(context, url, edit, open, read, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', withPreferences('multipart-changed'), read,
    undefined, hooks), /unexpected write/);
  assert.equal(server.writes.length, 1);
  await replay(context, recording, 'serial:first', open, read, undefined, hooks);
  assert.equal(server.writes.length, 3);
});

test('pins a multipart companion redirect in a reviewed plan', async (t) => {
  const { context, read, edit, url } = await setup(t);
  let plan;
  const hooks = { verifyWrites: async (responses, primary) => {
    plan ??= await observeWrites(responses, primary);
    return matchesWritePlan(responses, primary, plan);
  } };
  const open = withPreferences('redirect');
  const { recording } = await capture(context, url, edit, open, read, hooks);
  assert.equal(plan.steps[0].status, 302);
  await replay(context, recording, 'serial:first', open, read, undefined, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', withPreferences('redirect-other'), read,
    undefined, hooks), /verify all writes/);
});

test('checks the multipart status and redirect even with a permissive helper', async (t) => {
  for (const mode of ['multipart', 'redirect']) {
    const { context, read, edit, url } = await setup(t);
    const hooks = { verifyWrites: () => true };
    const { recording } = await capture(context, url, edit, withPreferences(mode), read, hooks);
    await assert.rejects(replay(context, recording, 'serial:first', withPreferences('redirect-other'),
      read, undefined, hooks), /verify all writes/);
  }
});

const backgroundForm = { path: '/locks', fields: { action: 'heartbeat', id: '42', tick: /[0-9]+/ } };

function withLock(mode) {
  return async (page) => {
    await withPreferences()(page);
    await page.route('**/locks', (route) => route.fulfill({ json: { ok: true } }));
    await page.evaluate((mode) => {
      const button = document.querySelector('button');
      const save = button.onclick;
      button.onclick = async () => {
        const body = new URLSearchParams({ action: 'heartbeat', id: '42', tick: String(Date.now()) });
        if (mode === 'extra') body.set('name', 'unexpected');
        if (mode === 'changed') body.set('action', 'save');
        await fetch('/locks', { method: 'POST', body });
        await save();
      };
    }, mode);
  };
}

test('keeps a lock refresh outside the save group and refuses a changed request', async (t) => {
  const { context, read, edit, url, server } = await setup(t);
  const open = withLock('valid');
  let seen = 0;
  const hooks = { verifyWrites, backgroundForm, onBackgroundWrite: () => seen++ };
  const { recording } = await capture(context, url, edit, open, read, hooks);
  assert.equal(seen, 1);
  assert.equal(recording.batch.steps.length, 2);
  await assert.rejects(replay(context, recording, 'serial:first', open, read, undefined, { verifyWrites }),
    /background form/);
  for (const change of ['extra', 'changed']) {
    await assert.rejects(replay(context, recording, 'serial:first', withLock(change), read, undefined, hooks),
      /unexpected write/);
    assert.equal(server.writes.length, 1);
  }
  await replay(context, recording, 'serial:first', open, read, undefined, hooks);
  assert.equal(seen, 3);
  assert.equal(server.writes.length, 3);
  const inspect = (action) => async (...args) => {
    const page = context.pages().at(-1);
    if (page) await page.evaluate(async (action) => {
      const body = new URLSearchParams({ action, id: '42', tick: '123' });
      await fetch('/locks', { method: 'POST', body });
    }, action);
    return read(...args);
  };
  await leftover(context, recording, open, inspect('heartbeat'), hooks);
  assert.equal(seen, 4);
  await assert.rejects(leftover(context, recording, open, inspect('save'), hooks), /verification tab/);
});

test('reports a changed background payload during capture', async (t) => {
  const { context, url, edit, read } = await setup(t);
  await assert.rejects(capture(context, url, edit, withLock('extra'), read, { verifyWrites, backgroundForm }),
    /Unexpected write at the background form path/);
});

test('carries a declared status and background form through resume into a generated test', async (t) => {
  const { cwd, run } = workspace(t);
  const server = await startProfile('full');
  t.after(server.close);
  const args = [resolve('dist/cli.js'), 'record', server.baseURL, '--run', '--driver', 'driver.mjs', '--json'];
  const driver = join(cwd, 'driver.mjs');
  const source = `
    ${withPreferences}
    ${withLock}
    export const backgroundForm = { path: '/locks', fields: { action: 'heartbeat', id: '42', tick: /[0-9]+/ } };
    export async function open(page) {
      await withLock('valid')(page);
      await page.route('**/profile', async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ok: true, status: 'publish' } });
      });
    }
    ${draftDriver().slice(draftDriver().indexOf('export async function read'))}
  `;
  writeFileSync(driver, source);
  const invalid = await run(...args, '--expect-status', 'publish');
  assert.equal(invalid.code, 1);
  assert.equal(server.writes.length, 0);
  const draft = await run(...args, '--draft-writes', 'checks.mjs', '--expect-status', 'publish',
    '--save-recording', 'edit.json');
  assert.equal(draft.code, 0, draft.stdout + draft.stderr);
  assert.equal(JSON.parse(draft.stdout).backgroundWrites, 1);
  const file = join(cwd, 'checks.mjs');
  const checks = readFileSync(file, 'utf8');
  assert.doesNotMatch(checks + draft.stdout + readFileSync(join(cwd, 'edit.json'), 'utf8'), /publish|heartbeat/);
  writeFileSync(file, checks.replace('plan, undefined', 'plan, ' + verifyWrites));
  const reviewed = source + "\nexport { verifyWrites } from './checks.mjs';";
  writeFileSync(driver, reviewed.replace("path: '/locks'", "path: '/other'"));
  const resume = () => run(...args, '--resume', 'edit.json', '--write', 'lost.spec.ts');
  assert.match((await resume()).stderr, /same background form/);
  assert.equal(server.writes.length, 1);
  writeFileSync(driver, reviewed);
  const result = await resume();
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).backgroundWrites, 11);
  assert.match(readFileSync(join(cwd, 'lost.spec.ts'), 'utf8'), /backgroundForm/);
  const regression = await run(resolve('node_modules/playwright/cli.js'), 'test',
    'lost.spec.ts', '--workers=1', '--reporter=json');
  assert.equal(regression.code, 1, regression.stderr);
  const report = JSON.parse(regression.stdout);
  assert.equal(report.stats.unexpected, 2);
  for (const entry of report.suites[0].specs)
    assert.match(entry.tests[0].results[0].error.message, /OVERWRITTEN/);
});

test('compares the underlying values even when both have changed since recording', async t => {
  const { context, url, edit, read, server } = await setup(t);
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = async page => {
    await page.getByLabel('Name').fill('Private');
    await page.getByLabel('City').fill('New city');
  };
  const custom = () => ({ name: 'Different', city: 'New city' });
  const report = await inspectRecording(context, recording, custom, { open });
  assert.deepEqual(report, { editor: ['changed', 'changed'], stored: ['changed', 'changed'], agree: [false, true] });
  let reads = 0;
  await assert.rejects(inspectRecording(context, recording, () => ({ ...custom(), name: String(++reads) })),
    /changed during inspection/);
  await assert.rejects(inspectRecording(context, recording, () => { throw Error('Private'); }), /READ_FAILED/);
  await assert.rejects(inspectRecording(context, recording, read, {
    open: () => { throw Error('Private'); },
  }), { message: 'Could not open the editor for observation.' });
  await assert.rejects(inspectRecording(context, recording, read, {
    open: page => page.evaluate(async () => { await fetch('/ping', { method: 'POST' }); }),
  }), /Unexpected write while opening/);
  assert.equal(context.pages().length, 0);
  assert.equal(server.writes.length, 1);
});
