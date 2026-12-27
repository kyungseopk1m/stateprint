import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
let clicked = false;
let button = '';
let notice = '';
const page = {
  request: {
    async get(path: string) {
      let body;
      if (path === '/api/profile') {
        button = 'Save';
        notice = 'Saved';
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
      return { ok: () => true, status: () => 200, json: async (): Promise<any> => body };
    },
  },
  getByRole(role: 'button', options: { name: string }) {
    if (options.name !== button || clicked) throw new Error('Unexpected button click');
    return { async click() { clicked = true; } };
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

async function checkExamples(cwd) {
  const readme = readFileSync(join(cwd, 'node_modules/stateprint/README.md'), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
  checkQuickStart(cwd, readme);
  const guide = readFileSync(join(root, 'docs/guide.md'), 'utf8').replaceAll('\r\n', '\n');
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
    writeFileSync(file, pageDouble + code);
    return file;
  });
  execFileSync(
    process.execPath,
    [tsc, '--strict', '--target', 'ES2022', '--module', 'NodeNext', ...files],
    { cwd, stdio: 'inherit' },
  );
  for (const file of files) {
    const url = pathToFileURL(file.replace(/\.mts$/, '.mjs'));
    // The query string creates a fresh module with a different server outcome.
    await import(url);
    await assert.rejects(import(url + '?fail'), (error) => {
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
  for (const file of ['LICENSE', 'README.md']) {
    assert.deepEqual(readFileSync(join(installed, file)), readFileSync(join(root, file)));
  }

  // Recheck type inference against the installed declarations outside the source tree.
  copyFileSync(join(root, 'test/types.ts'), join(cwd, 'types.ts'));
  for (const ext of ['cts', 'mts']) writeFileSync(join(cwd, 'consumer.' + ext), consumer);
  const options = { cwd, stdio: 'inherit' };
  const flags = ['--strict', '--target', 'ES2022', '--module', 'NodeNext', '--lib', 'ES2022'];
  const source = ['types.ts', 'consumer.cts', 'consumer.mts'];
  execFileSync(process.execPath, [tsc, ...flags, ...source], options);
  for (const ext of ['cjs', 'mjs']) {
    execFileSync(process.execPath, ['--unhandled-rejections=strict', 'consumer.' + ext], options);
  }
  await t.test('README and guide examples match the installed package', () => checkExamples(cwd));
  await t.test('the SQLite example catches a replaced row', { skip: !isBuiltin('node:sqlite') }, () => {
    copyFileSync(join(root, 'examples/sqlite.mjs'), join(cwd, 'sqlite.mjs'));
    const output = execFileSync(process.execPath, ['sqlite.mjs'], { cwd, encoding: 'utf8' });
    const docs = readFileSync(join(root, 'examples/README.md'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(docs.includes('```text\n' + output.trim() + '\n```'));
  });
});
