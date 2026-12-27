import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../../dist/generate.js';

test('generated Playwright checks distinguish partial saves from stale overwrites', (t) => {
  const dir = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'playwright.config.mjs'), 'export default { workers: 1, retries: 0 };');
  for (const mode of ['patch', 'full']) {
    const source = `import { test, expect } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server;
      test.beforeEach(async () => {server = await startProfile()});
      test.afterEach(async () => {server.close()});
      test('edit profile', async ({page}) => {
        await page.goto(server.baseURL + '/${mode === 'full' ? '?full' : ''}');
        await page.getByLabel('Name').fill('Sam');
        await page.getByLabel('City').fill('Oslo');
        await page.getByText('Save').click();
      });`;
    writeFileSync(join(dir, mode + '.spec.js'), generate(source, {}));
  }
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const res = spawnSync(process.execPath, [cli, 'test', '--reporter=json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 90000,
  });
  assert.equal(res.status, 1, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.stats.expected, 6, res.stdout.slice(-1600));
  assert.equal(data.stats.unexpected, 2);
  for (const suite of data.suites)
    for (const spec of suite.specs) {
      const failed = suite.file === 'full.spec.js' && spec.title.includes('stale');
      assert.equal(spec.ok, !failed);
      if (failed)
        assert.match(
          spec.tests[0].results[0].error.message,
          /Both independent edits should persist/,
        );
    }
});
