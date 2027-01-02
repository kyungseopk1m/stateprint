import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));

function npm(cwd, ...args) {
  const cli =
    process.env.npm_execpath ??
    (process.platform === 'win32' &&
      join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'));
  const options = { cwd, encoding: 'utf8' };
  return cli
    ? execFileSync(process.execPath, [cli, ...args], options)
    : execFileSync('npm', args, options);
}

const consumer = `
import { stateprint, StateprintError } from 'stateprint';

async function main() {
  let present = true;
  const deletion = await stateprint.verify({
    lookup: ids => ids.map(id => ({ id, present })),
    action() { present = false; },
    expect: { removed: ['x'] },
  });
  if (deletion.removed[0] !== 'x') throw new Error('Missing deletion result');

  try {
    await stateprint.verify({
      read: () => ({ title: 'old', city: 'Oslo' }),
      action() {},
      expect: { saved: { title: 'new' }, unchanged: ['city'] },
    });
  } catch (error) {
    if (error instanceof StateprintError && error.code === 'NOT_SAVED') return;
    throw error;
  }
  throw new Error('An unsaved edit passed');
}
main();
`;

const pageDouble = `
const fail = import.meta.url.endsWith('?fail');
const fault = new URL(import.meta.url).searchParams.get('fault');
export const events: string[] = [];
let clicked = false;
let button = '';
let notice = '';
const page = {
  request: {
    async get(path: string) {
      events.push('read');
      let body;
      if (path === '/profile') {
        button = 'Save';
        notice = 'Profile saved';
        body = { name: clicked ? 'Sam' : 'Lee', city: clicked && fail ? 'Oslo' : 'Paris' };
      } else if (path === '/bookmarks/42') {
        button = 'Save bookmark';
        notice = 'Bookmark saved';
        body = {
          title: clicked ? 'Reading list' : 'Old',
          tags: clicked && fail ? ['first'] : ['first', 'second'],
        };
      } else if (path === '/lookup?id=alpha&id=beta') {
        button = 'Delete both documents';
        notice = 'Documents deleted';
        body = [{ id: 'alpha', present: !clicked }, { id: 'beta', present: !clicked || fail }];
      } else if (path === '/documents') {
        button = 'Import documents';
        notice = 'Import complete';
        const keys = ['existing'];
        if (clicked) keys.push('alpha');
        if (clicked && !fail) keys.push('beta');
        body = { count: keys.length, results: keys.map(slug => ({ slug })) };
      } else if (path === '/tags') {
        button = 'Remove tags';
        notice = 'Bookmark updated';
        const ids = clicked && fail ? [1, 2, 3, 4] : [1, 2, 3];
        body = { count: ids.length, results: ids.map(id => ({ id })) };
      } else throw new Error('Unexpected request: ' + path);
      const broken = fault?.endsWith(clicked ? '-after' : '-before');
      const status = broken && fault?.startsWith('http-') ? 503 : 200;
      if (broken && status === 200) {
        if (fault?.startsWith('shape-')) {
          body = { results: [] };
        } else if (fault?.startsWith('envelope-')) {
          body = { error: 'private message' };
        } else if (Array.isArray(body)) {
          Object.assign(body[1], { present: false, error: 'private message' });
        } else {
          Object.assign(body, { error: 'private message' });
        }
      }
      let disposed = false;
      return {
        ok: () => status === 200, status: () => status,
        async json(): Promise<any> {
          if (disposed) throw new Error('Response was disposed');
          return body;
        },
        async dispose() { events.push('dispose'); disposed = true; },
      };
    },
  },
  getByRole(role: 'button', options: { name: string }) {
    if (options.name !== button || clicked) throw new Error('Unexpected button click');
    return {
      async click() {
        events.push('click');
        clicked = true;
      },
    };
  },
  getByText(text: string, options: { exact: boolean }) {
    if (!clicked || text !== notice) throw new Error('Unexpected notice');
    return { async waitFor() {} };
  },
};
`;

function checkQuickStart(cwd, readme) {
  const [, code, message] = readme.match(/^```js\n([\s\S]*?)^```\n\n```text\n([\s\S]*?)\n```$/m);
  const run = (source) => {
    writeFileSync(join(cwd, 'try.mjs'), source);
    return spawnSync(process.execPath, ['try.mjs'], { cwd, encoding: 'utf8' });
  };
  const failed = run(code);
  assert.equal(failed.status, 1, failed.stderr);
  assert.ok(failed.stderr.replaceAll('\r\n', '\n').includes(message), failed.stderr);
  for (const passing of [
    code.replace(", retained: '*'", ''),
    code.replace('ids = [2, 3]', 'ids = [1, 2, 3]'),
  ]) {
    const result = run(passing);
    assert.equal(result.status, 0, result.stderr);
  }
}

async function checkExistingTests(cwd, readme, guide) {
  function snippet(markdown, heading) {
    const section = markdown.split(heading + '\n')[1].split('\n##')[0];
    return section.match(/^```ts\n([\s\S]*?)^```/m)[1];
  }
  const deletion = snippet(readme, '## Add a check to an existing Playwright test');
  const products = snippet(guide, '### Check two records in the same read');
  const file = join(cwd, 'existing.mts');
  writeFileSync(file, `
    import { stateprint } from 'stateprint';
    export async function remove(listDocumentIds: () => string[], deleteSelected: () => void) {
      ${deletion}
    }
    type Product = { id: number; title: string; category: string };
    export async function edit(listProducts: () => Promise<Product[]>, saveCategories: () => void) {
      ${products}
    }
  `);
  execFileSync(process.execPath, [
    tsc, '--strict', '--target', 'ES2022', '--module', 'NodeNext', file,
  ], { cwd, stdio: 'inherit' });
  const { remove, edit } = await import(pathToFileURL(join(cwd, 'existing.mjs')));
  for (const cascade of [false, true]) {
    let ids = ['alpha', 'beta', 'gamma'];
    let writes = 0;
    const check = remove(() => ids, () => {
      writes++;
      ids = cascade ? [] : ['gamma'];
    });
    if (cascade) await assert.rejects(check, { code: 'UNEXPECTED_REMOVAL' });
    else await check;
    assert.equal(writes, 1);
  }

  const first = { id: 1, title: 'One', category: 'blue' };
  const second = { id: 2, title: 'Two', category: 'blue' };
  const green = (row) => ({ ...row, category: 'green' });
  for (const initial of [[first], [first, first], [first, second, second]]) {
    await assert.rejects(edit(async () => initial, () => assert.fail('unexpected write')), {
      message: 'Expected products 1 and 2',
    });
  }
  let overwritten = 0;
  await assert.rejects(
    edit(async () => overwritten
      ? [green({ ...first, title: 'Lost' }), green({ ...second, title: 'Lost' })]
      : [first, second], () => overwritten++),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.deepEqual(error.report.changed, ['firstTitle', 'secondTitle']);
      return true;
    },
  );
  assert.equal(overwritten, 1);
  let writes = 0;
  const snapshots = [
    [first, second],
    [green(first), second],
    [green(second), first],
    [green(second), green(first)],
  ];
  await edit(async () => snapshots.shift(), () => writes++);
  assert.equal(snapshots.length, 0, 'both categories must match on the same read');
  assert.equal(writes, 1);
}

async function checkExamples(cwd) {
  const readme = readFileSync(join(cwd, 'node_modules/stateprint/README.md'), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
  checkQuickStart(cwd, readme);
  const guide = readFileSync(join(root, 'docs/guide.md'), 'utf8').replaceAll('\r\n', '\n');
  await checkExistingTests(cwd, readme, guide);
  const examples = [readme, guide].join('\n');
  const blocks = [...examples.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].filter(([, code]) =>
    /^import .* from ['"]stateprint['"]/.test(code),
  );
  const codes = [
    'UNEXPECTED_CHANGE', 'UNEXPECTED_CHANGE', 'PARTIAL_REMOVAL', 'PARTIAL_CREATION', 'COLLECTION_CHANGED',
  ];
  assert.equal(blocks.length, codes.length);
  const files = blocks.map(([, code], i) => {
    const file = join(cwd, `example-${i}.mts`);
    const [dependency, ...body] = code.split('\n');
    const script = [pageDouble, dependency, 'export async function run() {', ...body, '}'];
    writeFileSync(file, script.join('\n'));
    return file;
  });
  execFileSync(
    process.execPath,
    [tsc, '--strict', '--target', 'ES2022', '--module', 'NodeNext', ...files],
    { cwd, stdio: 'inherit' },
  );
  for (const [i, file] of files.entries()) {
    const url = pathToFileURL(file.replace(/\.mts$/, '.mjs'));
    const read = ['read', 'dispose'];
    async function check(query = '') {
      const { run, events } = await import(url + query);
      try {
        await run();
      } finally {
        const order = query.endsWith('-before') ? read : [...read, 'click', ...read];
        assert.deepEqual(events, order, 'Unexpected actions in example ' + i + query);
      }
    }
    await check();
    for (const phase of ['before', 'after']) {
      await assert.rejects(check('?fault=http-' + phase), /failed \(503\)/);
      await assert.rejects(check('?fault=app-' + phase), {
        name: 'Error',
        message: 'Read failed in the app',
      });
      if (blocks[i][1].includes('lookup(')) {
        await assert.rejects(check('?fault=envelope-' + phase), /Read failed in the app/);
        await assert.rejects(check('?fault=shape-' + phase), /lookup\(\) must return an array/);
      }
    }
    await assert.rejects(check('?fail'), (error) => {
      const index = codes.indexOf(error.code);
      assert.notEqual(index, -1, `Unexpected error: ${error}`);
      codes.splice(index, 1);
      if ('changed' in error.report) assert.equal(error.code, 'UNEXPECTED_CHANGE');
      else if ('created' in error.report) assert.equal(error.code, 'PARTIAL_CREATION');
      else if ('unexpectedlyAdded' in error.report) assert.equal(error.code, 'COLLECTION_CHANGED');
      else assert.equal(error.code, 'PARTIAL_REMOVAL');
      assert.ok(
        examples.includes('```text\n' + error + '\n```'),
        `Documented output differs from ${error}`,
      );
      return true;
    });
  }
}

test('the installed tarball supports both CommonJS and ESM', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'stateprint-consumer-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const output = npm(root, 'pack', '--ignore-scripts', '--json', '--pack-destination', cwd);
  // npm 10 returns an array. npm 12 keys the results by package name.
  const [pack] = Object.values(JSON.parse(output));
  const modules = readdirSync(join(root, 'src')).filter((file) => file.endsWith('.ts'));
  const expected = new Set(['package.json', 'README.md', 'LICENSE']);
  for (const file of modules) {
    const name = file.slice(0, -3);
    expected.add(`dist/${name}.js`);
    expected.add(`dist/${name}.d.ts`);
  }
  assert.deepEqual(new Set(pack.files.map(file => file.path)), expected);

  writeFileSync(join(cwd, 'package.json'), '{"private":true}');
  const install = ['install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit'];
  npm(cwd, ...install, './' + pack.filename);

  const installed = join(cwd, 'node_modules/stateprint');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  assert.equal(manifest.bin.stateprint, 'dist/cli.js');
  execFileSync(process.execPath, ['-e', `
    const Reporter = require('stateprint/reporter');
    if (typeof new Reporter().onTestEnd !== 'function') process.exit(1);
  `], { cwd });
  const cli = join(installed, manifest.bin.stateprint);
  const usage = (...args) => execFileSync(process.execPath, [cli, ...args, '--help'], { cwd, encoding: 'utf8' });
  const overview = usage();
  assert.match(overview, /--dry-run/);
  const generate = usage('generate');
  const explore = usage('explore');
  assert.match(generate, /--write/);
  assert.doesNotMatch(generate, /--run|--driver|--runtime/);
  assert.match(explore, /--runtime-pair/);
  assert.doesNotMatch(explore, /--driver/);
  const help = usage('record');
  assert.match(help, /disposable record/);
  assert.match(help, /--driver file.mjs --check-save/);
  assert.match(help, /--inspect-recording/);
  assert.match(help, /without confirmation/);
  for (const output of [overview, help, explore, generate, usage('demo')])
    for (const line of output.split('\n')) assert.ok(line.length <= 80, line);
  const spec = join(cwd, 'sample.spec.ts');
  writeFileSync(spec, `import {test, expect} from 'playwright/test';
    test('edit', async ({page}) => {
      await page.goto('/edit');
      await page.getByLabel('City').fill('Oslo');
      await page.getByLabel('Name').fill('Lee');
      await page.getByText('Save').click();
    });`);
  symlinkSync(dirname(dirname(tsc)), join(cwd, 'node_modules/typescript'), 'junction');
  execFileSync(process.execPath, [cli, 'generate', spec, '--write'], { cwd });
  assert.match(readFileSync(join(cwd, 'sample.stateprint.spec.ts'), 'utf8'), /spOverlap/);

  for (const file of ['LICENSE', 'README.md']) {
    assert.deepEqual(readFileSync(join(installed, file)), readFileSync(join(root, file)));
  }

  copyFileSync(join(root, 'test/types.ts'), join(cwd, 'types.ts'));
  for (const ext of ['cts', 'mts']) writeFileSync(join(cwd, 'consumer.' + ext), consumer);
  const options = { cwd, stdio: 'inherit' };
  const flags = ['--strict', '--target', 'ES2022', '--module', 'NodeNext'];
  const source = ['types.ts', 'consumer.cts', 'consumer.mts'];
  execFileSync(process.execPath, [tsc, ...flags, '--lib', 'ES2022', ...source], options);
  for (const ext of ['cjs', 'mjs']) {
    execFileSync(process.execPath, ['--unhandled-rejections=strict', 'consumer.' + ext], options);
  }
  await t.test('README and guide examples match the installed package', () => checkExamples(cwd));
  const runner = dirname(fileURLToPath(import.meta.resolve('playwright')));
  symlinkSync(runner, join(cwd, 'node_modules/playwright'), 'junction');
  symlinkSync(join(root, 'node_modules/@types'), join(cwd, 'node_modules/@types'), 'junction');
  copyFileSync(join(root, 'test/record-types.ts'), join(cwd, 'record-types.ts'));
  execFileSync(process.execPath, [
    tsc, ...flags, '--lib', 'ES2022,DOM', '--types', 'node', '--noEmit', 'record-types.ts',
  ], options);
  await t.test('the standalone Playwright spec runs outside the repo', { skip: !isBuiltin('node:sqlite') }, () => {
    copyFileSync(join(root, 'examples/playwright/delete.spec.mjs'), join(cwd, 'delete.spec.mjs'));
    const result = execFileSync(process.execPath, [
      join(runner, 'cli.js'), 'test', 'delete.spec.mjs', '--workers=1', '--reporter=json,stateprint/summary',
    ], { cwd, encoding: 'utf8' });
    const html = readFileSync(join(cwd, 'stateprint-report.html'), 'utf8');
    assert.match(html, /Stateprint replay · passed/);
    assert.doesNotMatch(html, /delete\.spec/);
    const { stats } = JSON.parse(result);
    assert.equal(stats.expected, 2);
    assert.equal(stats.skipped, 0);
  });
  await t.test('the SQLite examples match the documented output', { skip: !isBuiltin('node:sqlite') }, () => {
    copyFileSync(join(root, 'examples/sqlite.mjs'), join(cwd, 'sqlite.mjs'));
    const output = execFileSync(process.execPath, ['sqlite.mjs'], { cwd, encoding: 'utf8' });
    assert.match(output, /Archive, filtered list · PASS · Stored IDs \[1,2\]/);
    assert.match(output, /Archive, ID lookup · NOT_REMOVED · Stored IDs \[1,2\]/);
    assert.match(output, /Delete, ID lookup · PASS · Stored IDs \[2\]/);
    const docs = readFileSync(join(root, 'examples/README.md'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(docs.includes('```text\n' + output.trim() + '\n```'));
  });
});
