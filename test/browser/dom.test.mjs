import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

test('checks the submitted changes before replay and leaves the original intact', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = readFileSync('examples/playwright/profile.mjs', 'utf8')
    .replace(
      '<button>Save',
      '<label>Public <input type="checkbox"></label><input type="file" id="file"><button>Save',
    )
    .replace("querySelectorAll('input')", "querySelectorAll('input[name]')")
    .replace(
      'const edits = {};',
      'await new Promise(resolve=>setTimeout(resolve,60)); const edits = {};',
    );
  writeFileSync(join(cwd, 'server.mjs'), profile);
  writeFileSync(join(cwd, 'sample.txt'), 'sample');
  for (const full of [false, true, 'same']) {
    const file = 'profile-' + full + '.spec.ts';
    const source = `import { test, expect } from 'playwright/test';
import { startProfile } from './server.mjs';
let server;
test.beforeEach(async()=>{server=await startProfile()});
test.afterEach(async()=>server.close());
test('edit',async({page})=>{
 await page.goto(server.baseURL+'/${full ? '?full' : ''}');
 ${full ? '' : "await page.getByLabel('Public').check();"}
 await page.getByLabel('Name').fill('Ada');
 await page.getByLabel('City').fill('${full === 'same' ? 'Ada' : 'York'}');
 ${full === true ? "await page.setInputFiles('#file', 'sample.txt');" : ''}
 await page.getByRole('button',{name:'Save'}).click();
 await expect(page.getByRole('status')).toHaveText('Profile saved');
});`;
    writeFileSync(join(cwd, file), source);
    const result = spawnSync(
      process.execPath,
      [
        resolve('dist/cli.js'),
        'explore',
        file,
        '--title',
        'edit',
        '--dom',
        ...(full === true ? ['--runtime-pair', '9,10'] : []),
        '--run',
        '--write',
        '--json',
      ],
      { cwd, encoding: 'utf8', timeout: 120000 },
    );
    assert.equal(result.status, full === 'same' ? 2 : full ? 3 : 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.dom, full === 'same' ? 'unverified' : full ? 'PUT' : 'PATCH');
    assert.equal(report.baseline, 'passed');
    assert.doesNotMatch(result.stdout, /Ada|York/);
    assert.equal(readFileSync(join(cwd, file), 'utf8'), source);
    assert.ok(!readdirSync(cwd).some((name) => name.includes('.dom.stateprint')));
    if (full === 'same') {
      assert.deepEqual(report.results, []);
      continue;
    }
    assert.equal(report.results.length, 1);
    assert.deepEqual(report.results[0].fields, [9, 10]);
    const [pair] = report.results;
    assert.equal(Boolean(pair.file), full);
    assert.deepEqual(
      pair.orders,
      [0, 1].map((first) => ({
        first,
        serial: 'preserved',
        stale: full ? 'overwritten' : 'preserved',
      })),
    );
  }
});
