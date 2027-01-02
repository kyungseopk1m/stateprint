import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { mkdirSync, symlinkSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startProfile } from '../../examples/playwright/profile.mjs';

function run(cwd, ...args) {
  return new Promise((resolve) =>
    execFile(process.execPath, args, { cwd, timeout: 90000 }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, stdout, stderr }),
    ),
  );
}
for (const mode of ['full', 'patch', 'name only', 'reject', 'conflict']) {
  test('records one edit and checks ' + mode, async (t) => {
    const server = await startProfile(mode);
    const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
    t.after(() => {
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    writeFileSync(
      join(cwd, 'driver.mjs'),
      `import {appendFileSync} from 'node:fs';
 export const open = undefined;
 export async function edit(page){
 appendFileSync('count','1');
 await page.getByLabel('Name').fill('Ada');
 await page.getByLabel('City').fill('York');
 await page.getByRole('button',{name:'Save'}).click();
 await page.getByText('Profile saved').waitFor();
 }`,
    );
    const args = [
      resolve('dist/cli.js'),
      'record',
      server.baseURL + '/',
      '--run',
      '--driver',
      'driver.mjs',
      '--json',
      '--write',
      'lost.spec.ts',
    ];
    if (mode === 'full') {
      args.push('--settle-ms', '550');
      const runner = join(cwd, 'node_modules/@playwright/test');
      mkdirSync(join(runner, 'node_modules'), { recursive: true });
      writeFileSync(join(runner, 'package.json'), '{"main":"index.js"}');
      writeFileSync(join(runner, 'index.js'), "module.exports = require('playwright/test');");
      symlinkSync(resolve('node_modules/playwright'), join(runner, 'node_modules/playwright'), 'junction');
    }
    const r = await run(cwd, ...args);
    const expected = mode === 'full' ? 3 : mode === 'patch' ? 0 : 2;
    assert.equal(r.code, expected, r.stdout + r.stderr);
    assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '1');
    assert.doesNotMatch(r.stdout, /Ada|York|Lee|London/);
    const report = JSON.parse(r.stdout);
    assert.equal(existsSync(join(cwd, 'lost.spec.ts')), mode === 'full');
    if (mode === 'conflict') {
      assert.equal(report.status, 'conflict');
      assert.equal(report.httpStatus, 412);
      assert.ok(!('mismatch' in report));
      assert.equal(report.phase, 'second-save');
      assert.equal(report.stage, 'stale:first');
      assert.deepEqual(report.left, ['original', 'demonstrated']);
      assert.equal(server.writes.length, 6);
      return;
    }
    if (expected === 2) {
      assert.equal(report.status, 'inconclusive');
      assert.equal(report.left, null);
      assert.equal(server.writes.length, 1);
      return;
    }
    assert.equal(report.results.length, 4);
    assert.deepEqual(report.left, ['original', mode === 'full' ? 'demonstrated' : 'original']);
    if (mode === 'full') {
      const generated = readFileSync(join(cwd, 'lost.spec.ts'), 'utf8');
      assert.match(generated, /"settleMs": 550/);
      assert.ok(generated.includes("import { test } from '@playwright/test';"));
      const replay = await run(
        cwd,
        resolve('node_modules/playwright/cli.js'),
        'test',
        'lost.spec.ts',
        '--workers=1',
        '--reporter=json,' + resolve('dist/summary.js'),
      );
      assert.equal(replay.code, 1, replay.stderr);
      assert.match(replay.stderr, /Stateprint replay failed · stateprint-report\.html/);
      assert.ok(existsSync(join(cwd, 'stateprint-report.html')), replay.stderr);
      const html = readFileSync(join(cwd, 'stateprint-report.html'), 'utf8');
      assert.doesNotMatch(html, /Ada|York|Lee|London|127\.0\.0\.1|lost\.spec|driver\.mjs/);
      for (const side of ['first', 'second'])
        assert.ok(
          html.includes(`stale:${side}</td><td>0</td><td>failed</td><td>OVERWRITTEN`),
          html,
        );
      const data = JSON.parse(replay.stdout);
      assert.equal(data.stats.unexpected, 2);
      for (const spec of data.suites[0].specs)
        assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);
      assert.equal((await run(cwd, ...args)).code, 1);
      assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '1');
    }
  });
}

test('rejects bad arguments before the driver runs', async (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = resolve('dist/cli.js');
  writeFileSync(
    join(cwd, 'driver.mjs'),
    "import { writeFileSync } from 'node:fs'; writeFileSync('started','');",
  );
  for (const args of [
    ['http://localhost:8080', '--write', 'missing/lost.spec.ts'],
    ...['349', '500.5', '10001', 'NaN'].map((n) => ['http://localhost', '--settle-ms', n]),
    ['https://example.com'],
    ['http://127.0.0.1/?q=private'],
    ['http://localhost:8080', '--storage-state='],
    ['http://localhost:8080', '--helpers', 'driver.mjs'],
  ]) {
    const r = await run(cwd, cli, 'record', '--driver', 'driver.mjs', '--run', ...args);
    assert.equal(r.code, 1);
    assert.ok(!existsSync(join(cwd, 'started')));
  }
  const r = await run(cwd, cli, 'record', 'http://localhost', '--helpers', 'driver.mjs', '--run');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /terminal/);
  assert.ok(!existsSync(join(cwd, 'started')));
  assert.equal((await run(cwd, cli, 'record', '-h')).code, 0);
});

test('stops on ambiguous, sensitive, rejected or unacknowledged writes', async (t) => {
  const server = await startProfile();
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const reasons = {
    retry: /Multiple writes observed\. Check each request/,
    extra: /Both values matched request 1 of 2 \(PATCH\)/,
    earlier: /Both values matched request 2 of 2 \(PATCH\)/,
    redirect: /Multiple writes observed\. Check each request/,
    nested: /Multiple writes observed\. Check each request/,
    stream: /Multiple writes observed\. Check each request/,
    empty: /Multiple writes observed\. Check each request/,
    third: /Multiple writes observed\. Check each request/,
    sensitive: /identifiable/,
    'private-name': /identifiable/,
    userPin: /identifiable/,
    userPINCode: /identifiable/,
    OTPCode: /identifiable/,
    ccNumber: /identifiable/,
    cc: /identifiable/,
    'private-card': /identifiable/,
    'private-test-id': /identifiable/,
    conflict: /conflict/,
    'extra-conflict': /Multiple writes/,
    driver: /^Could not verify this step\.$/,
    autosave: /before a button click/,
    link: /without a recognized button click/,
    'no-write': /No same-origin HTTP write/,
    hang: /unique successful/,
  };
  for (const [mode, reason] of Object.entries(reasons)) {
    const path = join(cwd, 'driver.mjs');
    writeFileSync(
      path,
      `export async function edit(page){
 const mode=${JSON.stringify(mode)};
 if(mode==='retry'){
   await page.route('**/profile',async route=>{
     await new Promise(resolve=>setTimeout(resolve,600));
     await route.fulfill({status:409,body:'{}'});
   });
   await page.evaluate(()=>{
     const send=window.fetch;
     window.fetch=async (...args)=>{
       const response=await send(...args);
       if(response.status===409)setTimeout(()=>send(...args),50);
       return response;
     };
   });
 }
 if(mode==='sensitive')await page.locator('[name=city]').evaluate(el=>el.setAttribute('aria-label','user_pin'));
 if(mode==='private-name')await page.locator('[name=city]').evaluate(el=>el.dataset.name='apiKey');
 if(['userPin','userPINCode','OTPCode','ccNumber','cc'].includes(mode))
   await page.locator('[name=city]').evaluate((el,name)=>el.dataset.name=name,mode);
 if(mode==='private-card')await page.locator('[name=city]').evaluate(el=>el.dataset.testid='billing_cc-number');
 if(mode==='private-test-id')await page.locator('[name=city]').evaluate(el=>el.dataset.testid='password');
 if(mode==='no-write')await page.locator('button').evaluate(el=>el.onclick=null);
 if(mode==='driver')throw new Error('Write failed: private data');
 if(mode==='redirect')await page.route('**/profile',route=>route.fulfill({status:308,headers:{location:'/profile/'}}));
 const paired=['empty','third','earlier','nested','stream'].includes(mode);
 if(paired)await page.evaluate(mode=>{
   const send=window.fetch;
   window.fetch=async (...args)=>{
     const extra=()=>send('/private?apiKey=private',{method:'POST',body:new URLSearchParams({other:'test'})});
     if(mode==='empty')await send('/extra',{method:'POST'});
     else if(mode==='nested')await send('/extra',{...args[1],body:JSON.stringify({profile:JSON.parse(args[1].body)})});
     else if(mode==='stream')await send(new Request('/extra',args[1]).clone());
     else await extra();
     const response=await send(...args);
     if(mode==='third')await extra();
     return response;
   };
 },mode);
 if(mode.startsWith('extra'))await page.locator('button').evaluate(el=>el.addEventListener('click',()=>setTimeout(()=>fetch('/extra',{method:'POST',body:new URLSearchParams({other:'test'})}),200)));
 if(mode.endsWith('conflict')||mode==='hang')await page.route('**/profile',route=> mode==='hang'?undefined:route.fulfill({status:409,body:'{}'}));
 await page.locator('[name=name]').fill('Ada'+mode);
 await page.locator('[name=city]').fill('York'+mode);
 if(mode==='autosave')await page.evaluate(()=>fetch('/private',{method:'POST'}).then(()=>{}));
 if(mode==='link'){
   await page.locator('button').evaluate(btn=>{
     const link = document.createElement('a');
     link.textContent='Save';
     link.href='#';
     link.onclick=btn.onclick;
     btn.replaceWith(link);
   });
   await page.getByRole('link').click();
   return;
 }
 await page.getByRole('button').click();
 if(paired)await page.getByText('Profile saved').waitFor();
 }`,
    );
    const r = await run(
      cwd,
      resolve('dist/cli.js'),
      'record',
      server.baseURL,
      '--driver',
      path,
      '--run',
      '--write',
      'lost.spec.ts',
      '--json',
    );
    assert.equal(r.code, 2, r.stderr + r.stdout);
    const result = JSON.parse(r.stdout);
    assert.equal(result.stage, 'record');
    assert.equal(result.status, mode === 'conflict' ? 'conflict' : 'inconclusive');
    assert.equal(result.httpStatus, mode === 'conflict' ? 409 : undefined);
    assert.equal(result.phase, mode === 'conflict' ? 'demonstration' : undefined);
    assert.doesNotMatch(r.stdout, /Ada|York|private data/);
    assert.match(result.reason, reason);
    if (mode === 'third')
      assert.match(result.reason, /3 writes \(POST after click, PATCH after click, POST after click\)/);
    assert.doesNotMatch(r.stdout, /apiKey|password|private|127\.0\.0\.1/);
    assert.ok(!existsSync(join(cwd, 'lost.spec.ts')));
  }
});

test('checks for additional writes during replay and waits for loaded controls', async (t) => {
  const server = await startProfile();
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(
    join(cwd, 'driver.mjs'),
    `let first=true;
 export async function open(page){
 if(first)return;
 await page.evaluate(()=>{
  for(const el of document.querySelectorAll('input')){
    const value=el.value;el.value='';setTimeout(()=>el.value=value,300);
  }
  document.querySelector('button').addEventListener('click',()=>setTimeout(()=>fetch('/other',{method:'POST'}),200));
 });
 }
 export async function edit(page){
 first=false;
 await page.getByLabel('Name').fill('Ada');
 await page.getByLabel('City').fill('York');
 await page.getByRole('button').click();
 }`,
  );
  const r = await run(
    cwd,
    resolve('dist/cli.js'),
    'record',
    server.baseURL,
    '--driver',
    'driver.mjs',
    '--run',
    '--write',
    'lost.spec.ts',
    '--json',
  );
  assert.equal(r.code, 2, r.stderr + r.stdout);
  assert.equal(JSON.parse(r.stdout).reason, 'Unexpected write observed.');
  assert.equal(server.writes.length, 2);
  assert.ok(!existsSync(join(cwd, 'lost.spec.ts')));
});

const edit = `export async function edit(page) {
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('City').fill('York');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Profile saved').waitFor();
}`;

const read = `export async function read(request, url) {
  return request.get(new URL('/profile', url).href);
}`;

const cached = `export async function open(page) {
  await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input')];
    const row = JSON.parse(localStorage.getItem('profile'));
    if (row) for (const input of inputs) input.value = input.defaultValue = row[input.name];
    document.querySelector('button').addEventListener('click', () => {
      const snapshot = Object.fromEntries(inputs.map(input => [input.name, input.value]));
      localStorage.setItem('profile', JSON.stringify(snapshot));
    });
  });
}`;

async function recordWith(t, mode, helpers, { plainJs = false, options = [], json = true } = {}) {
  const server = await startProfile(mode);
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const filename = plainJs ? 'helpers/driver.js' : 'driver.mjs';
  if (plainJs) {
    mkdirSync(join(cwd, 'helpers'));
    writeFileSync(join(cwd, 'helpers/package.json'), '{}');
  }
  writeFileSync(join(cwd, filename), [edit, helpers].join('\n'));
  const args = ['--driver', filename, '--run', '--write', 'lost.spec.ts', ...options];
  if (json) args.push('--json');
  const r = await run(cwd, resolve('dist/cli.js'), 'record', server.baseURL, ...args);
  assert.doesNotMatch(r.stdout, /Ada|York|Lee|London|private/);
  assert.doesNotMatch(r.stderr.replaceAll(cwd, ''), /Ada|York|Lee|London|private/);
  return {
    cwd,
    server,
    code: r.code,
    result: json ? JSON.parse(r.stdout) : r.stdout,
    spec: join(cwd, 'lost.spec.ts'),
  };
}

for (const [at, stage, save, expected, observed] of [
  [2, 'serial:first', 1, ['original', 'demonstrated'], ['demonstrated', 'demonstrated']],
  [6, 'stale:first', 2, ['original', 'original'], ['original', 'demonstrated']],
  [8, 'serial:second', 1, ['demonstrated', 'original'], ['demonstrated', 'demonstrated']],
  [12, 'stale:second', 2, ['original', 'original'], ['demonstrated', 'original']],
]) {
  test('explains an unpersisted edit in demonstration order: ' + stage, async (t) => {
    const httpStatus = 202;
    const driver = `let writes = 0;
export async function open(page) {
  await page.route('**/profile', async route => {
    if (++writes === ${at})
      return route.fulfill({ status: ${httpStatus}, json: { error: 'private' } });
    await route.continue();
  });
}`;
    const { code, result, spec, server } = await recordWith(t, 'patch', driver + read);
    assert.equal(code, 2);
    assert.equal(result.stage, stage);
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, save === 1 ? 'FIRST_SAVE_MISMATCH' : 'SECOND_SAVE_MISMATCH');
    assert.deepEqual(result.mismatch, { save, httpStatus, expected, observed });
    assert.deepEqual(result.left, observed);
    assert.equal(server.writes.length, at - 1);
    assert.ok(!existsSync(spec));
  });
}

const rejected = `let writes = 0;
export async function open(page) {
  await page.route('**/profile', async route => {
    if (++writes === 6)
      return route.fulfill({ json: { error: 'private' } });
    await route.continue();
  });
}`;

for (const [signal, status] of [
  ["(await response.json()).error === 'private'", 'rejected'],
  ["'true'", 'inconclusive'],
  ['Promise.reject(new Error("private"))', 'inconclusive'],
]) {
  test('checks the rejection signal before reporting a stale save: ' + signal, async (t) => {
    const driver = rejected + read + 'export async function isRejected(response) { return ' + signal + '; }';
    const { code, result, spec, server } = await recordWith(t, 'patch', driver);
    assert.equal(code, 2);
    assert.equal(result.status, status);
    assert.equal(result.reason, 'SECOND_SAVE_MISMATCH');
    assert.equal(result.stage, 'stale:first');
    assert.deepEqual(result.left, ['original', 'demonstrated']);
    assert.equal(server.writes.length, 5);
    assert.ok(!existsSync(spec));
  });
}

for (const attempt of [3, 4]) {
  test('withdraws the rejection on storage check ' + attempt, async (t) => {
    const driver = rejected + `
let reads = 0;
export const isRejected = () => true;
export function read(request, url) {
  if (writes === 6 && ++reads >= ${attempt}) return { name: 'Lee', city: 'London' };
  return request.get(new URL('/profile', url).href);
}`;
    const { code, result, spec, server } = await recordWith(t, 'patch', driver);
    assert.equal(code, 2);
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, 'SECOND_SAVE_MISMATCH');
    assert.deepEqual(result.mismatch.observed, ['original', 'demonstrated']);
    assert.deepEqual(result.left, ['original', 'original']);
    assert.equal(server.writes.length, 5);
    assert.ok(!existsSync(spec));
  });
}

test('keeps a rollback after a successful read distinct from a rejection', async (t) => {
  const driver = `let writes = 0;
let reads = 0;
export const isRejected = () => true;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes === 6 && ++reads > 1)
    await page.getByLabel('City').evaluate(input => { input.value = 'York'; });
}
export function read(request, url) {
  if (reads > 1) return { name: 'Lee', city: 'York' };
  return request.get(new URL('/profile', url).href);
}`;
  const { code, result, spec } = await recordWith(t, 'patch', driver);
  assert.equal(code, 2);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.reason, 'SECOND_SAVE_MISMATCH');
  assert.deepEqual(result.left, ['original', 'demonstrated']);
  assert.ok(!existsSync(spec));
});

test('keeps an earlier overwrite when the other order is rejected', async (t) => {
  const driver = rejected.replace('=== 6', '=== 12') + read + 'export const isRejected = () => true;';
  const { code, result, spec } = await recordWith(t, 'full', driver);
  assert.equal(code, 2);
  assert.equal(result.status, 'rejected');
  assert.equal(result.stage, 'stale:second');
  assert.deepEqual(result.results, [
    { scenario: 'serial:first', outcome: 'preserved' },
    { scenario: 'stale:first', outcome: 'overwritten' },
    { scenario: 'serial:second', outcome: 'preserved' },
  ]);
  assert.ok(!existsSync(spec));
});

test('does not turn a confirmed overwrite into a rejection', async (t) => {
  const { code, result, spec } = await recordWith(t, 'full', read + 'export const isRejected = () => true;');
  assert.equal(code, 3);
  assert.equal(result.status, 'possible-overwrite');
  assert.ok(existsSync(spec));
});

test('explains a reverted field in the serial control without generating a regression', async (t) => {
  const driver = `let writes = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes === 3) await page.getByLabel('Name').evaluate(input => { input.value = 'Ada'; });
}`;
  const { code, result, spec, server } = await recordWith(t, 'patch', driver);
  assert.equal(code, 2);
  assert.equal(result.stage, 'serial:first');
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.reason, 'OVERWRITTEN');
  assert.deepEqual(result.mismatch, {
    save: 2,
    httpStatus: 200,
    expected: ['original', 'original'],
    observed: ['demonstrated', 'original'],
  });
  assert.equal(server.writes.length, 3);
  assert.ok(!existsSync(spec));
});

test('names the field saved first when the serial control runs in reverse', async (t) => {
  const driver = `let writes = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes === 9) await page.getByLabel('City').evaluate(input => { input.value = 'York'; });
}`;
  const { code, result, spec, server } = await recordWith(t, 'patch', driver, { json: false });
  assert.equal(code, 2);
  assert.match(result, /serial:second OVERWRITTEN/);
  assert.match(result, /Field 2  demonstrated \(expected original\)/);
  assert.match(result, /Field 2 reverted/);
  assert.equal(server.writes.length, 9);
  assert.ok(!existsSync(spec));
});

test('explains a mismatch in the terminal even if the final read fails', async (t) => {
  const driver = `let writes = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes !== 2) return;
  if (page.context().pages().length === 1) throw new Error('private');
  await page.getByLabel('Name').evaluate(input => { input.value = 'private'; });
}`;
  const { code, result, spec, server } = await recordWith(t, 'patch', driver, { json: false });
  assert.equal(code, 2);
  assert.match(result, /serial:first FIRST_SAVE_MISMATCH/);
  assert.match(result, /Save 1 returned HTTP 200/);
  assert.match(result, /At the failed check, in demonstration order/);
  assert.match(result, /Field 1  changed \(expected original\)/);
  assert.match(result, /Field 2  demonstrated \(as expected\)/);
  assert.match(result, /Could not read what is left/);
  assert.equal(server.writes.length, 2);
  assert.ok(!existsSync(spec));
});

test('keeps the mismatch separate from a later read after both editors close', async (t) => {
  const driver = `let writes = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes === 3 && page.context().pages().length > 1) {
    await page.getByLabel('City').evaluate(input => { input.value = 'private'; });
  }
}`;
  const { code, result, spec, server } = await recordWith(t, 'patch', driver);
  assert.equal(code, 2);
  assert.equal(result.reason, 'SECOND_SAVE_MISMATCH');
  assert.deepEqual(result.mismatch, {
    save: 2,
    httpStatus: 200,
    expected: ['original', 'original'],
    observed: ['original', 'changed'],
  });
  assert.deepEqual(result.left, ['original', 'original']);
  assert.equal(server.writes.length, 3);
  assert.ok(!existsSync(spec));

  const text = await recordWith(t, 'patch', driver, { json: false });
  assert.equal(text.code, 2);
  assert.match(text.result, /At the failed check.*Field 2  changed \(expected original\)/s);
  assert.match(text.result, /Left in the record.*Field 2  city  original/s);
  assert.equal(text.server.writes.length, 3);
  assert.ok(!existsSync(text.spec));
});

test('does not generate a regression from a single stale snapshot', async (t) => {
  const driver = `let writes = 0;
let reads = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PUT') writes++; });
  if (writes === 6 && ++reads === 2) {
    await page.getByLabel('Name').evaluate(input => { input.value = 'Lee'; });
  }
}`;
  const { code, result, spec, server } = await recordWith(t, 'full', driver);
  assert.equal(code, 2);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.stage, 'stale:first');
  assert.equal(result.reason, 'The result changed during confirmation.');
  assert.ok(!('mismatch' in result));
  assert.equal(server.writes.length, 6);
  assert.ok(!existsSync(spec));
});

for (const [writes, side] of [[6, 'first'], [12, 'second']]) {
  test('rejects a stale pair that recovers after closing the editors: ' + side, async (t) => {
    const driver = `let writes = 0;
export async function open(page) {
  page.on('request', request => { if (request.method() === 'PATCH') writes++; });
  if (writes === ${writes} && page.context().pages().length > 1) {
    await page.getByLabel('${side === 'first' ? 'Name' : 'City'}').evaluate(input => {
      input.value = '${side === 'first' ? 'Ada' : 'York'}';
    });
  }
}`;
    const { code, result, spec, server } = await recordWith(t, 'patch', driver);
    assert.equal(code, 2, JSON.stringify(result));
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.stage, 'stale:' + side);
    assert.equal(result.reason, 'The result changed after closing the editors.');
    assert.deepEqual(result.left, ['original', 'original']);
    assert.equal(server.writes.length, writes);
    assert.ok(!existsSync(spec));
  });
}

for (const [mode, method, key, value, left] of [
  ['patch', 'PATCH', 'city', 'York', 'demonstrated'],
  ['full', 'PUT', 'name', 'Lee', 'original'],
]) {
  test('checks storage after closing both editors before the next reset: ' + mode, async (t) => {
    const driver = `let writes = 0;
let closed = false;
export async function open(page) {
  page.on('request', request => { if (request.method() === '${method}') writes++; });
  closed = writes === 6 && page.context().pages().length === 1;
}
export async function read(request, url) {
  const profile = await (await request.get(new URL('/profile', url).href)).json();
  return closed ? { ...profile, ${key}: '${value}' } : profile;
}`;
    const { code, result, spec, server } = await recordWith(t, mode, driver);
    assert.equal(code, 2, JSON.stringify(result));
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.stage, 'stale:first');
    assert.equal(result.reason, 'Editor and stored values disagree.');
    assert.equal(result.readSource, 'helper');
    assert.deepEqual(result.left, ['original', left]);
    assert.equal(server.writes.length, 6);
    assert.ok(!existsSync(spec));
  });
}

for (const retryStatus of [200, 503]) {
  test('reports a conflict retry with HTTP ' + retryStatus, async (t) => {
    const driver =
      read +
      `
let version = 0;
export async function open(page) {
  let loaded = version;
  let retry = false;
  await page.route('**/profile', async route => {
    if (loaded !== version) {
      loaded = version;
      retry = true;
      return route.fulfill({ status: 409, json: {} });
    }
    if (retry && ${retryStatus} !== 200) return route.fulfill({ status: ${retryStatus}, json: {} });
    version++;
    await route.continue();
  });
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await send(...args);
      return response.status === 409 ? send(...args) : response;
    };
  });
}`;
    const { code, result, spec } = await recordWith(t, 'patch', driver);
    assert.ok(!existsSync(spec));
    if (retryStatus === 503) {
      assert.equal(code, 2);
      assert.equal(result.status, 'inconclusive');
      assert.equal(result.reason, 'Unexpected write observed.');
      assert.equal(result.stage, 'stale:first');
    } else {
      assert.equal(code, 0, JSON.stringify(result));
      assert.equal(result.status, 'preserved');
      assert.deepEqual(
        result.results.map((r) => [r.scenario, r.retriedAfter]),
        [
          ['serial:first', undefined],
          ['stale:first', 409],
          ['serial:second', undefined],
          ['stale:second', 409],
        ],
      );
    }
  });
}

for (const mode of ['other tab', 'confirmation', 'conflict', 'stale retry']) {
  test('rejects a second write during replay: ' + mode, async (t) => {
    const driver = `
const mode = ${JSON.stringify(mode)};
const secondSave = mode === 'stale retry' ? 6 : 3;
let saves = 0;
let first;
let late;
let reads = 0;
const retry = page => page.evaluate(mode => fetch('/profile', {
  method: 'PATCH', headers: {'content-type': 'application/json'}, body: mode === 'stale retry' ? '{"city":"London"}' : '{"name":"Lee"}'
}).then(response => response.ok), mode);
export async function open(page) {
  if (late && ++reads === 2) {
    const previous = late;
    late = null;
    await retry(previous);
  }
  await page.route('**/profile', async route => {
    saves++;
    if (saves === secondSave - 1) first = page;
    if (saves === secondSave) {
      if (mode === 'stale retry') {
        await route.fulfill({ status: 412, body: '{}' });
        await new Promise(resolve => setTimeout(resolve, 70));
        await retry(first);
        return;
      }
      if (mode === 'confirmation') late = page;
      else await retry(first);
      if (mode === 'conflict') return route.fulfill({ status: 412, body: '{}' });
    }
    await route.continue();
  });
}`;
    const { code, result, server, spec } = await recordWith(
      t,
      'patch',
      mode === 'stale retry' ? driver + read : driver,
    );
    assert.equal(result.status, 'inconclusive', JSON.stringify(result));
    assert.equal(result.reason, 'Unexpected write observed.');
    assert.equal(code, 2);
    assert.equal(result.stage, mode === 'stale retry' ? 'stale:first' : 'serial:first');
    assert.equal(server.writes.length, mode === 'stale retry' ? 6 : mode === 'conflict' ? 3 : 4);
    assert.ok(!existsSync(spec));
  });
}

for (const mode of ['patch', 'full']) {
  test('leaves a known value changed between scenarios untouched: ' + mode, async (t) => {
    const driver = `let writes = 0;
let closed = 0;
export async function open(page) {
  page.on('request', r => { if (['PATCH', 'PUT'].includes(r.method())) writes++; });
  if (writes !== 6 || page.context().pages().length !== 1 || ++closed !== 2) return;
  const name = '${mode === 'patch' ? 'Ada' : 'Lee'}';
  await page.request.patch(new URL('/profile', page.url()).href, { data: { name } });
  await page.reload();
}`;
    const { code, result, spec, server } = await recordWith(t, mode, driver + read);
    assert.equal(code, 2, JSON.stringify(result));
    assert.equal(result.stage, 'serial:second');
    assert.equal(result.reason, 'The record changed before the next scenario.');
    assert.deepEqual(result.left, [mode === 'patch' ? 'demonstrated' : 'original', 'original']);
    assert.equal(server.writes.length, 7);
    assert.ok(!existsSync(spec));
  });
}

test('checks the server before trusting an older cached editor', async (t) => {
  const before = await recordWith(t, 'patch', cached);
  assert.equal(before.code, 3);
  assert.ok(existsSync(before.spec));
  const after = await recordWith(t, 'patch', cached + read);
  assert.equal(after.code, 2);
  assert.equal(after.result.readSource, 'helper');
  assert.equal(after.result.status, 'inconclusive');
  assert.equal(after.result.stage, 'stale:first');
  assert.equal(after.result.reason, 'Editor and stored values disagree.');
  assert.deepEqual(after.result.left, ['original', 'original']);
  assert.equal(after.server.writes.length, 6);
  assert.ok(!existsSync(after.spec));
  for (const { server } of [before, after]) {
    const response = await fetch(server.baseURL + '/profile');
    assert.deepEqual(await response.json(), { name: 'Lee', city: 'London' });
  }
});

test('keeps the API helper in a generated regression and fails closed if it disappears', async (t) => {
  const open = 'export async function open(page) { await page.getByLabel("Name").waitFor(); }';
  const { cwd, server, code, result, spec } = await recordWith(t, 'full', open + read);
  assert.equal(code, 3);
  assert.equal(result.readSource, 'helper');
  assert.match(readFileSync(spec, 'utf8'), /const \{ open, read \} = await import\(/);
  const args = [
    resolve('node_modules/playwright/cli.js'),
    'test',
    'lost.spec.ts',
    '--workers=1',
    '--reporter=json',
  ];
  const replay = await run(cwd, ...args);
  assert.equal(replay.code, 1);
  const data = JSON.parse(replay.stdout);
  assert.equal(data.stats.unexpected, 2);
  for (const spec of data.suites[0].specs)
    assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);
  const writes = server.writes.length;
  writeFileSync(join(cwd, 'driver.mjs'), open + 'export const read = undefined;');
  const missing = await run(cwd, ...args);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /read helper is required/);
  assert.equal(server.writes.length, writes);
  writeFileSync(join(cwd, 'driver.mjs'), read);
  const noOpen = await run(cwd, ...args);
  assert.equal(noOpen.code, 1);
  assert.match(noOpen.stdout, /open helper is required/);
  assert.equal(server.writes.length, writes);
});

test('never replays a stale original value from the first editor', async (t) => {
  const open = `export async function open(page) {
    await page.getByLabel('Name').evaluate(input => {
      if (input.value === 'Lee') input.value = input.defaultValue = 'Outdated';
    });
  }`;
  const { code, result, server, spec } = await recordWith(t, 'full', open + read);
  assert.equal(code, 2);
  assert.equal(result.stage, 'record');
  assert.equal(result.reason, 'Editor and stored values disagree.');
  assert.equal(server.writes.length, 1);
  assert.deepEqual(server.writes[0], { name: 'Ada', city: 'York' });
  assert.ok(!existsSync(spec));
});

test('stops before replay on failed or incomplete reads', async (t) => {
  for (const [body, reason, writes = 0] of [
    ["throw new Error('private')", 'READ_FAILED'],
    ['return new Promise(() => {})', 'READ_FAILED'],
    ["return request.get(new URL('/missing', url).href)", 'READ_FAILED'],
    ["return {name: 'Ada'}", 'READ_FIELD_MISMATCH'],
    ["return {name: 'Ada', city: 'private'}", 'Editor and stored values disagree.', 1],
    ["return {name: 'Lee', city: 'London'}", 'Editor and stored values disagree.', 1],
  ]) {
    const helper = `export async function read(request, url) { ${body} }`;
    const { code, result, server, spec } = await recordWith(t, 'patch', helper);
    assert.equal(code, 2);
    assert.equal(result.stage, 'record');
    assert.equal(result.reason, reason);
    assert.equal(server.writes.length, writes);
    assert.ok(!existsSync(spec));
  }
});

for (const [phase, writes] of [
  ['first-save', 1],
  ['reset', 3],
]) {
  test('identifies a rejected ' + phase + ' during replay', async (t) => {
    const server = await startProfile();
    const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
    t.after(() => {
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    writeFileSync(
      join(cwd, 'driver.mjs'),
      `let saves = 0;
export async function open(page) {
  await page.route('**/profile', route => {
    if (saves++ === ${writes}) return route.fulfill({status: 409, body: '{}'});
    return route.continue();
  });
}
` + edit,
    );
    const args = ['--driver', 'driver.mjs', '--run', '--write', 'lost.spec.ts'];
    const r = await run(cwd, resolve('dist/cli.js'), 'record', server.baseURL, ...args);
    assert.equal(r.code, 2, r.stderr + r.stdout);
    assert.ok(r.stdout.includes('conflict during ' + phase + ' (HTTP 409)'), r.stdout);
    assert.match(r.stdout, /slow save may still/);
    assert.equal(server.writes.length, writes);
    assert.ok(!existsSync(join(cwd, 'lost.spec.ts')));
  });
}

test('reads the record again after a save gets no response', async (t) => {
  const server = await startProfile('no reply');
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, 'driver.mjs'), edit);
  const r = await run(
    cwd,
    resolve('dist/cli.js'),
    'record',
    server.baseURL,
    '--driver',
    'driver.mjs',
    '--run',
  );
  assert.equal(r.code, 2, r.stderr + r.stdout);
  assert.equal(server.writes.length, 2);
  assert.match(r.stdout, /^serial:first Write failed\./);
  assert.match(r.stdout, /slow save may still/);
  assert.match(r.stdout, /\n {2}name {2}original\n {2}city {2}demonstrated\n$/);
  assert.doesNotMatch(r.stdout, /Ada|York|Lee|London/);
});

for (const source of ['editor', 'open', 'cookie'])
  test(
    'reports what is left after an interrupt with ' + source,
    { skip: process.platform === 'win32' && 'Windows cannot send SIGINT to a child' },
    async (t) => {
      const withReader = source !== 'editor';
      const server = await startProfile(source === 'cookie' ? 'cookie' : 'full');
      const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
      t.after(() => {
        server.close();
        rmSync(cwd, { recursive: true, force: true });
      });
      const open = `export async function open(page) {
      await page.context().addCookies([{ name: 'fixture', value: 'ready', url: page.url() }]);
    }`;
      const auth = `export async function read(request, url) {
      const state = await request.storageState();
      if (!state.cookies.some(c => c.name === 'fixture')) throw new Error('No session.');
      return request.get(new URL('/profile', url).href);
    }`;
      writeFileSync(
        join(cwd, 'driver.mjs'),
        (source === 'open' ? open : '') + (withReader ? auth : '') + edit,
      );
      const child = fork(
        resolve('dist/cli.js'),
        ['record', server.baseURL, '--driver', 'driver.mjs', '--run', '--json'],
        { cwd, silent: true, timeout: 30000, killSignal: 'SIGKILL' },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      const closed = new Promise((done) => child.on('close', done));
      while (server.writes.length < 2 && child.exitCode === null && child.signalCode === null)
        await new Promise((done) => setTimeout(done, 10));
      child.kill('SIGINT');
      assert.equal(await closed, 130, stdout);
      assert.equal(server.writes.length, 2);
      assert.deepEqual(JSON.parse(stdout), {
        status: 'interrupted',
        stage: 'serial:first',
        ...(withReader && { readSource: 'helper' }),
        left: ['original', 'demonstrated'],
      });
    },
  );

describe('checks the final read before writing a regression', { concurrency: 2 }, () => {
  for (const mode of ['patch', 'full', 'failed read', 'interrupt', 'extra write', 'close change']) {
    test(mode, async (t) => {
      const reader = ['patch', 'failed read', 'extra write', 'close change'].includes(mode)
        ? `export async function read(request, url) {
  const profile = await (await request.get(new URL('/profile', url).href)).json();
  if (closed !== 2) return profile;
  if ('${mode}' === 'close change' && !last.isClosed()) return profile;
  if ('${mode}' === 'close change') return { ...profile, city: 'Other' };
  if ('${mode}' === 'failed read') throw new Error('failed read');
  if ('${mode}' === 'extra write') {
    await last.evaluate(() => fetch('/private', { method: 'POST' }).then(r => r.status));
    return profile;
  }
  return { ...profile, city: 'York' };
}`
        : '';
      const driver = `let writes = 0;
let closed = 0;
let last;
export async function open(page) {
  page.on('request', r => { if (['PUT', 'PATCH'].includes(r.method())) writes++; });
  last = page;
  if (writes !== 12 || page.context().pages().length !== 1 || ++closed !== 2) return;
  if ('${mode}' === 'interrupt') {
    const done = page.waitForEvent('close');
    process.emit('SIGINT', 'SIGINT');
    return done;
  }
  if ('${mode}' === 'full')
    await page.getByLabel('City').evaluate(input => { input.value = 'London'; });
}
${reader}`;
      const patch = mode === 'patch';
      const { code, result, spec, server } = await recordWith(t, patch ? 'patch' : 'full', driver);
      assert.equal(code, mode === 'interrupt' ? 130 : 2, JSON.stringify(result));
      assert.equal(result.status, mode === 'interrupt' ? 'interrupted' : 'inconclusive');
      assert.equal(result.stage, 'verify');
      if (reader) assert.equal(result.readSource, 'helper');
      if (mode === 'failed read') assert.equal(result.reason, 'Could not verify the final state.');
      if (mode === 'close change')
        assert.equal(result.reason, 'The record changed while closing the verification tab.');
      if (mode === 'extra write')
        assert.equal(result.reason, 'Unexpected write from a verification tab.');
      if (mode !== 'interrupt') {
        assert.deepEqual(
          result.results.map((r) => r.scenario),
          ['serial:first', 'stale:first', 'serial:second'],
        );
        assert.equal(result.results[1].outcome, patch ? 'preserved' : 'overwritten');
      }
      if (mode === 'full' || patch) {
        assert.equal(result.reason, 'The result changed on the final read.');
        assert.deepEqual(result.left, ['original', patch ? 'demonstrated' : 'original']);
      } else assert.equal(result.left, null);
      assert.equal(server.writes.length, 12);
      assert.ok(!existsSync(spec));
    });
  }
});

test('keeps an interrupt during the final read after a conflict', async (t) => {
  const driver = `let writes = 0;
export async function open(page) {
  page.on('request', r => { if (r.method() === 'PATCH') writes++; });
  if (writes !== 6 || page.context().pages().length !== 1) return;
  const done = page.waitForEvent('close');
  process.emit('SIGINT', 'SIGINT');
  await done;
}`;
  const { code, result, spec, server } = await recordWith(t, 'conflict', driver);
  assert.equal(code, 130, JSON.stringify(result));
  assert.equal(result.status, 'interrupted');
  assert.equal(result.stage, 'stale:first');
  assert.equal(result.left, null);
  assert.equal(server.writes.length, 6);
  assert.ok(!existsSync(spec));
});

test('keeps an interrupt while closing the last writer', async (t) => {
  const { code, result, server, spec } = await recordWith(
    t,
    'full',
    `
let saves = 0;
export async function open(page) {
  page.on('request', request => {
    if (request.method() === 'PUT' && ++saves === 12)
      page.once('close', () => process.emit('SIGINT'));
  });
}`,
  );
  assert.equal(server.writes.length, 12);
  assert.equal(code, 130);
  assert.equal(result.status, 'interrupted');
  assert.ok(!existsSync(spec));
});

async function checkGeneratedReplay(cwd) {
  const types = await run(
    cwd,
    resolve('node_modules/typescript/bin/tsc'),
    '--noEmit',
    '--strict',
    '--allowJs',
    '--module',
    'NodeNext',
    '--target',
    'ES2022',
    '--skipLibCheck',
    'lost.spec.ts',
  );
  assert.equal(types.code, 0, types.stdout + types.stderr);
  const replay = await run(
    cwd,
    resolve('node_modules/playwright/cli.js'),
    'test',
    'lost.spec.ts',
    '--workers=1',
    '--reporter=json',
  );
  assert.equal(replay.code, 1);
  const report = JSON.parse(replay.stdout);
  assert.equal(report.stats.unexpected, 2);
  for (const spec of report.suites[0].specs)
    assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);
}

test('carries an explicit service worker setting into the generated test', async (t) => {
  const driver = `export async function open(page) {
    await page.evaluate(async () => {
      document.querySelector('button').id = 'save-profile';
      const sw = navigator.serviceWorker;
      const registration = await sw.register('/worker.js');
      if (registration && !sw.controller)
        await new Promise(resolve => sw.addEventListener('controllerchange', resolve, {once:true}));
    });
  }`;
  const normal = await recordWith(t, 'worker', driver);
  assert.equal(normal.code, 2);
  assert.match(normal.result.reason, /--block-service-workers/);
  assert.equal(normal.server.writes.length, 1);
  assert.ok(!existsSync(normal.spec));
  const { cwd, code, result, spec } = await recordWith(t, 'worker', driver, {
    plainJs: true,
    options: ['--block-service-workers'],
  });
  assert.equal(code, 3);
  assert.equal(result.serviceWorkers, 'block');
  assert.match(readFileSync(spec, 'utf8'), /"buttonCss": .*save-profile/);
  assert.match(readFileSync(spec, 'utf8'), /import \{ open \} from "\.\/helpers\/driver\.js"/);
  assert.match(readFileSync(spec, 'utf8'), /test.use\(\{ serviceWorkers: 'block' \}\)/);
  await checkGeneratedReplay(cwd);
});

test('type-checks and runs a generated regression for streamed JSON', async (t) => {
  const open = `export async function open(page) {
    await page.evaluate(() => {
      const form = document.createElement('form');
      form.onsubmit = event => event.preventDefault();
      form.innerHTML = '<fieldset></fieldset>';
      form.firstChild.append(...document.querySelectorAll('label,button'));
      document.body.append(form);
      const send = window.fetch;
      window.fetch = (url, options) => send(new Request(url, options).clone());
    });
  }`;
  const { cwd, code, result, spec } = await recordWith(t, 'stream', open + read);
  assert.equal(code, 3);
  assert.match(readFileSync(spec, 'utf8'), /"buttonScope": "fieldset"/);
  assert.equal(result.matchedBy, 'response');
  assert.equal(result.readSource, 'helper');
  await checkGeneratedReplay(cwd);
});

test('closes Chromium before opening an editor if interrupted during launch', async (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, 'driver.mjs'),
    `import { chromium } from 'playwright';
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options) => {
  const browser = await launch(options);
  browser.on('disconnected', () => console.error('closed'));
  process.emit('SIGINT', 'SIGINT');
  return browser;
};
export function edit() { throw Error('unexpected edit'); }`,
  );
  const result = await run(
    cwd,
    resolve('dist/cli.js'),
    'record',
    'http://127.0.0.1:1/',
    '--run',
    '--driver',
    'driver.mjs',
    '--json',
  );
  assert.equal(result.code, 130, result.stderr);
  assert.match(result.stderr, /closed/);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'interrupted', stage: 'setup', left: null });
});

test('requires the Playwright runner before a demo or recording with --write', async (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = join(cwd, 'node_modules/playwright');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: 'playwright',
    exports: { '.': './index.js', './package.json': './package.json' },
  }));
  writeFileSync(join(pkg, 'index.js'), 'exports.chromium = {};');
  const cli = resolve('dist/cli.js');
  for (const args of [
    ['demo'],
    ['record', 'http://localhost/', '--run', '--driver', 'missing.mjs', '--write', 'lost.spec.ts'],
  ]) {
    const result = await run(cwd, cli, ...args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Playwright 1\.38/);
    assert.ok(!existsSync(join(cwd, 'lost.spec.ts')));
  }
});
