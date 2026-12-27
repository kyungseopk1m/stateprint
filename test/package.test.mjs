import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('the installed tarball supports both CommonJS and ESM', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'stateprint-consumer-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const output = npm(root, 'pack', '--ignore-scripts', '--json', '--pack-destination', cwd);
  // npm 10 returns an array. npm 12 keys the results by package name.
  const [pack] = Object.values(JSON.parse(output));
  const modules = readdirSync(join(root, 'src')).filter((file) => file.endsWith('.ts'));
  const allowed = new Set(['package.json', 'README.md', 'LICENSE', 'LICENSE.md']);
  for (const file of modules) {
    const name = file.slice(0, -3);
    allowed.add(`dist/${name}.js`);
    allowed.add(`dist/${name}.d.ts`);
  }
  for (const { path } of pack.files)
    assert.ok(allowed.has(path), `Unexpected file in package: ${path}`);

  writeFileSync(join(cwd, 'package.json'), '{"private":true}');
  const install = ['install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit'];
  npm(cwd, ...install, './' + pack.filename);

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
});
