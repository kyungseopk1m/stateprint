import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startProfile } from '../../examples/playwright/profile.mjs';

test('requires a usable helper before launching a browser', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, 'terminal.mjs'),
    "Object.defineProperty(process.stdin, 'isTTY', { value: true });",
  );
  for (const [source, error] of [
    ['export function edit() {}', /Export open.*or read/],
    ['export const open = 1', /Export open/],
    ['export const read = false', /Export read/],
    ['export const beforeSave = true', /Export beforeSave/],
    ['export function verifyWrites() {}', /Export verifyWrites.*read helper/],
    ['export function read() {} export const verifyWrites = 1', /Export verifyWrites/],
  ]) {
    writeFileSync(join(cwd, 'helpers.mjs'), source);
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        './terminal.mjs',
        resolve('dist/cli.js'),
        'record',
        'http://localhost',
        '--run',
        '--helpers',
        'helpers.mjs',
      ],
      { cwd, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
});

const person = `import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
Object.defineProperty(process.stdin, 'isTTY', { value: true });
const launch = chromium.launch.bind(chromium);
let demonstrated = false;
chromium.launch = async (options) => {
  if (options.headless) throw new Error('Expected an interactive browser.');
  const browser = await launch({ ...options, headless: true });
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await newContext(options);
    await context.addInitScript(() => {
      const send = window.fetch;
      window.fetch = (url, init) => send(url + '?id=42', init);
    });
    await context.route(/id=42/, async (route) => {
      const url = route.request().url().replace('?id=42', '');
      await route.fulfill({ response: await route.fetch({ url }) });
    });
    if (demonstrated) return context;
    demonstrated = true;
    context.once('page', (page) => process.once('message', async (action) => {
      if (action !== 'edit') return;
      await page.getByLabel('Name').fill('Ada');
      await page.getByLabel('City').fill('York');
      const group = page.getByRole('group', { name: 'Profile' });
      const scope = await group.count() ? group : page;
      await scope.getByRole('button', { name: 'Save' }).click();
      await page.getByText('Profile saved').waitFor();
      process.send('saved');
    }));
    return context;
  };
  return browser;
};`;

for (const [answer, code, writes, other, helpers] of [
  ['y\n', 3, 12],
  ['y\n', 3, 12, null, 'both'],
  ['n\n', 2, 1, null, 'open'],
  ['\x03', 130, 1, null, 'read'],
  ['\x03', 130, 0, null, 'read'],
  ['y\n', 2, 2, 'Lee'],
  ['y\n', 2, 2, 'Zoe'],
  ['n\n', 2, 1],
  ['\n', 2, 1],
  [null, 2, 1],
  ['SIGINT', 130, 1],
]) {
  test(
    'asks before repeating the save: ' +
      JSON.stringify(answer) +
      (writes === 0 ? ' before editing' : helpers ? ' with helpers' : other ? ' after ' + other : ''),
    async (t) => {
      if (answer === 'SIGINT' && process.platform === 'win32') return t.skip('No SIGINT');
      const server = await startProfile('full');
      const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
      t.after(() => {
        server.close();
        rmSync(cwd, { recursive: true, force: true });
      });
      const ctrlC = answer === '\x03';
      const terminal = "Object.defineProperty(process.stderr, 'isTTY', {value:true});";
      writeFileSync(join(cwd, 'person.mjs'), person + (ctrlC ? terminal : ''));
      const options = helpers ? ['--helpers', 'helpers.mjs'] : ['--json'];
      if (ctrlC) options.push('--json');
      if (helpers) {
        const open = `import { appendFileSync } from 'node:fs';
export async function open(page) {
  await page.getByLabel('City').waitFor();
  await page.locator('button').evaluate((button, grouped) => {
    if (!grouped) {
      button.id = 'profile-save';
      return;
    }
    const form = document.createElement('form');
    form.onsubmit = event => event.preventDefault();
    form.innerHTML = '<fieldset><legend>Profile</legend></fieldset><button>Save</button>';
    form.firstChild.append(...document.querySelectorAll('label'), button);
    document.body.append(form);
  }, ${helpers === 'both'});
  appendFileSync('opened', '.');
}`;
        const read = `export async function read(request, url) {
  return request.get(new URL('/profile', url).href);
}`;
        const edit = "export function edit() { throw new Error('Should not edit'); }";
        const hooks = helpers === 'both' ? [open, read, edit] : [helpers === 'open' ? open : read];
        writeFileSync(join(cwd, 'helpers.mjs'), hooks.join('\n'));
      }
      const child = fork(
        resolve('dist/cli.js'),
        ['record', server.baseURL, '--run', ...options, '--write', 'lost.spec.ts'],
        {
          cwd,
          silent: true,
          timeout: 60000,
          killSignal: 'SIGKILL',
          execArgv: ['--import', './person.mjs'],
        },
      );
      let stdout = '';
      let stderr = '';
      let asked = 0;
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', async (chunk) => {
        stderr += chunk;
        if (asked === 0 && stderr.includes('Press Enter')) {
          asked = 1;
          if (writes === 0) {
            child.send('cancel');
            child.stdin.write(answer);
          } else child.send('edit');
        } else if (asked === 1 && stderr.includes('[y/N]')) {
          asked = 2;
          if (other)
            await fetch(server.baseURL + '/profile', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: other }),
            });
          if (answer === 'SIGINT') child.kill(answer);
          else if (answer === null) child.stdin.end();
          else child.stdin.write(answer);
        }
      });
      child.on('message', () => child.stdin.write('\n'));
      const exit = await new Promise((done) => child.on('close', done));
      assert.equal(exit, code, stdout + stderr);
      assert.equal(asked, writes === 0 ? 1 : 2);
      assert.equal(server.writes.length, writes);
      assert.equal(existsSync(join(cwd, 'lost.spec.ts')), code === 3);
      if (writes === 0) {
        assert.deepEqual(JSON.parse(stdout), {
          status: 'interrupted',
          stage: 'record',
          readSource: 'helper',
          left: null,
        });
        return;
      }
      assert.match(stderr, /input\[name="name"\] {2}"Lee" -> "Ada"/);
      assert.match(stderr, /input\[name="city"\] {2}"London" -> "York"/);
      const marker = {
        both: ' (fieldset containing both fields)',
        open: ' (button[id="profile-save"])',
      }[helpers] ?? '';
      assert.ok(
        stderr.includes('"Save"' + marker + ' sends PUT ' + server.baseURL + '/profile?id=42\n'),
      );
      assert.match(stderr, /up to 12 more times/);
      if (code === 3) assert.doesNotMatch(readFileSync(join(cwd, 'lost.spec.ts'), 'utf8'), /id=42/);
      assert.doesNotMatch(stdout, /Ada|York|Lee|London/);
      if (ctrlC) {
        const result = JSON.parse(stdout);
        assert.equal(result.status, 'interrupted');
        assert.equal(result.stage, 'confirm');
        assert.equal(result.readSource, 'helper');
      } else if (helpers) {
        const opens = readFileSync(join(cwd, 'opened'), 'utf8').length;
        assert.ok(opens >= 3);
        if (code === 3) {
          assert.ok(opens > writes);
          assert.match(stdout, /Read source: helper/);
          assert.match(stdout, /Saving "city" from a stale tab reverted "name"/);
          assert.match(stdout, /Saving "name" from a stale tab reverted "city"/);
          const spec = readFileSync(join(cwd, 'lost.spec.ts'), 'utf8');
          assert.match(spec, /const \{ open, read \} = await import\("\.\/helpers\.mjs"\)/);
          assert.match(spec, /"buttonScope": "fieldset"/);
          assert.doesNotMatch(spec, /Should not edit/);
        } else assert.match(stdout, /cancelled/);
      } else if (code !== 3)
        assert.deepEqual(
          JSON.parse(stdout),
          other
            ? {
                status: 'inconclusive',
                stage: 'serial:first',
                reason: other === 'Lee'
                  ? 'The record changed before the next scenario.'
                  : 'Unexpected starting values.',
                left: [other === 'Lee' ? 'original' : 'changed', 'demonstrated'],
              }
            : {
                status: code === 130 ? 'interrupted' : 'cancelled',
                stage: 'confirm',
                left: ['demonstrated', 'demonstrated'],
              },
        );
    },
  );
}

test('drafts a helper interactively without asking to replay the save', async (t) => {
  const server = await startProfile('full');
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, 'person.mjs'), person);
  writeFileSync(join(cwd, 'helpers.mjs'), `
    export async function read(api, url) { return api.get(url + 'profile'); }
    export async function open(page) {
      await page.route('**/preferences*', (route) =>
        route.fulfill({ json: { success: true, errors: [] } }));
      await page.locator('button').evaluate(button => {
        const save = button.onclick;
        button.onclick = async () => {
          await fetch('/preferences', { method: 'POST', body: new URLSearchParams({ theme: 'dark' }) });
          await save();
        };
      });
    }
  `);
  const child = fork(resolve('dist/cli.js'), [
    'record', server.baseURL, '--run', '--helpers', 'helpers.mjs', '--draft-writes', 'checks.mjs', '--json',
  ], { cwd, silent: true, timeout: 30000, execArgv: ['--import', './person.mjs'] });
  let stdout = '';
  let stderr = '';
  let sent = false;
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => {
    stderr += chunk;
    if (!sent && stderr.includes('Press Enter')) {
      sent = true;
      child.send('edit');
    }
  });
  child.on('message', () => child.stdin.write('\n'));
  const code = await new Promise(done => child.on('close', done));
  assert.equal(code, 0, stderr + stdout);
  assert.doesNotMatch(stderr, /Continue/);
  assert.equal(JSON.parse(stdout).status, 'drafted');
  assert.equal(server.writes.length, 1);
  assert.match(readFileSync(join(cwd, 'checks.mjs'), 'utf8'), /success=true/);
});
