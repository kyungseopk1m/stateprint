import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startProfile } from '../../examples/playwright/profile.mjs';

function run(cwd, ...args) {
  return new Promise((resolve) =>
    execFile(process.execPath, args, { cwd, timeout: 90000 }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, stdout, stderr }),
    ),
  );
}
for (const mode of ['full', 'patch', 'name only', 'reject']) {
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
    const r = await run(cwd, ...args);
    const expected = mode === 'full' ? 3 : mode === 'patch' ? 0 : 2;
    assert.equal(r.code, expected, r.stdout + r.stderr);
    assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), '1');
    assert.doesNotMatch(r.stdout, /Ada|York|Lee|London/);
    const report = JSON.parse(r.stdout);
    assert.equal(existsSync(join(cwd, 'lost.spec.ts')), mode === 'full');
    if (expected === 2) {
      assert.equal(report.status, 'inconclusive');
      assert.equal(server.writes.length, 1);
      return;
    }
    assert.equal(report.results.length, 4);
    if (mode === 'full') {
      const replay = await run(
        cwd,
        resolve('node_modules/playwright/cli.js'),
        'test',
        'lost.spec.ts',
        '--workers=1',
        '--reporter=json',
      );
      assert.equal(replay.code, 1, replay.stderr);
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
    ['https://example.com'],
    ['http://127.0.0.1/?q=private'],
    ['http://localhost:8080', '--storage-state='],
  ]) {
    const r = await run(cwd, cli, 'record', '--driver', 'driver.mjs', '--run', ...args);
    assert.equal(r.code, 1);
    assert.ok(!existsSync(join(cwd, 'started')));
  }
  assert.equal((await run(cwd, cli, 'record', '-h')).code, 0);
});

test('stops on ambiguous, sensitive, rejected or unacknowledged writes', async (t) => {
  const server = await startProfile();
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  for (const mode of ['extra', 'sensitive', 'conflict', 'hang']) {
    const path = join(cwd, 'driver.mjs');
    writeFileSync(
      path,
      `export async function edit(page){
 const mode=${JSON.stringify(mode)};
 if(mode==='sensitive')await page.locator('[name=city]').evaluate(el=>el.setAttribute('aria-label','user_pin'));
 if(mode==='extra')await page.locator('button').evaluate(el=>el.addEventListener('click',()=>setTimeout(()=>fetch('/extra',{method:'POST'}),200)));
 if(mode==='conflict'||mode==='hang')await page.route('**/profile',route=> mode==='hang'?undefined:route.fulfill({status:409,body:'{}'}));
 await page.locator('[name=name]').fill('Ada'+mode);
 await page.locator('[name=city]').fill('York'+mode);
 await page.getByRole('button').click();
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
    assert.match(
      result.reason,
      mode === 'conflict'
        ? /conflict/
        : mode === 'sensitive'
          ? /identifiable/
          : /unique successful/,
    );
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
  assert.equal(JSON.parse(r.stdout).reason, 'Multiple writes observed.');
  assert.equal(server.writes.length, 2);
  assert.ok(!existsSync(join(cwd, 'lost.spec.ts')));
});

// Drives the interactive path headlessly. The test process plays the person at the terminal.
const person = `import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
Object.defineProperty(process.stdin, 'isTTY', { value: true });
const launch = chromium.launch.bind(chromium);
chromium.launch = async () => {
  const browser = await launch();
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    // The editor saves to a URL with a query. The server only knows the plain path.
    await context.addInitScript(() => {
      const send = window.fetch;
      window.fetch = (url, init) => send(url + '?id=42', init);
    });
    await context.route(/id=42/, async (route) => {
      const url = route.request().url().replace('?id=42', '');
      await route.fulfill({ response: await route.fetch({ url }) });
    });
    context.once('page', (page) => process.once('message', async () => {
      await page.getByLabel('Name').fill('Ada');
      await page.getByLabel('City').fill('York');
      await page.getByRole('button', { name: 'Save' }).click();
      await page.getByText('Profile saved').waitFor();
      process.send('saved');
    }));
    return context;
  };
  return browser;
};`;

for (const [answer, code, writes, revert] of [
  ['y\n', 3, 12],
  // Another client undoes one field while the prompt waits: 1 + 1 + 12.
  ['y\n', 3, 14, true],
  ['n\n', 2, 1],
  ['\n', 2, 1],
  [null, 2, 1],
]) {
  test(
    'asks before repeating the save: ' + JSON.stringify(answer) + (revert ? ' after a revert' : ''),
    async (t) => {
      const server = await startProfile('full');
      const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
      t.after(() => {
        server.close();
        rmSync(cwd, { recursive: true, force: true });
      });
      writeFileSync(join(cwd, 'person.mjs'), person);
      const child = fork(
        resolve('dist/cli.js'),
        ['record', server.baseURL, '--run', '--json', '--write', 'lost.spec.ts'],
        { cwd, silent: true, timeout: 60000, execArgv: ['--import', './person.mjs'] },
      );
      let stdout = '';
      let stderr = '';
      let asked = 0;
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', async (chunk) => {
        stderr += chunk;
        if (asked === 0 && stderr.includes('Press Enter')) {
          asked = 1;
          child.send('edit');
        } else if (asked === 1 && stderr.includes('[y/N]')) {
          asked = 2;
          if (revert)
            await fetch(server.baseURL + '/profile', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: 'Lee' }),
            });
          if (answer === null) child.stdin.end();
          else child.stdin.write(answer);
        }
      });
      child.on('message', () => child.stdin.write('\n'));
      const exit = await new Promise((done) => child.on('close', done));
      assert.equal(exit, code, stdout + stderr);
      assert.equal(asked, 2);
      assert.equal(server.writes.length, writes);
      assert.equal(existsSync(join(cwd, 'lost.spec.ts')), code === 3);
      assert.match(stderr, /input\[name="name"\] {2}"Lee" -> "Ada"/);
      assert.match(stderr, /input\[name="city"\] {2}"London" -> "York"/);
      assert.ok(stderr.includes('"Save" sends PUT ' + server.baseURL + '/profile?id=42\n'));
      assert.match(stderr, /up to 12 more times/);
      if (code === 3) assert.doesNotMatch(readFileSync(join(cwd, 'lost.spec.ts'), 'utf8'), /id=42/);
      assert.doesNotMatch(stdout, /Ada|York|Lee|London/);
      if (code === 2)
        assert.deepEqual(JSON.parse(stdout), { status: 'cancelled', stage: 'confirm' });
    },
  );
}
