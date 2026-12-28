import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('reuses a page object through both save orders and the generated regression', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
  const runner = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const run = (...args) =>
    spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120000 });
  for (const helper of [false, true, 'runtime'])
    for (const full of [false, true]) {
      const file = 'editor-' + helper + '-' + full + '.spec.ts';
      const source = `import { test, expect, type Page } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server;
      test.beforeEach(async () => { server = await startProfile(); });
      test.afterEach(async () => { server.close(); });
      class Editor {
        constructor(readonly page: Page) {}
        get name() { return this.page.getByLabel('Name'); }
        city() { return this.page.getByLabel('City'); }
        async fillProfile(name: string, city: string) {
          await this.name.fill(name);
          await this.city().fill(city);
        }
        async save() {
          await this.page.getByRole('button', {name:'Save'}).click();
          await expect(this.page.getByRole('status')).toHaveText('Profile saved');
        }
      }
      test('edit', async ({page}) => {
        const editor = new Editor(page);
        await page.goto(server.baseURL + '/${full ? '?full' : ''}');
        ${helper ? "await editor.fillProfile('Sam', 'Oslo');" : "await editor.name.fill('Sam'); await editor.city().fill('Oslo');"}
        await editor.save();
      });`;
      writeFileSync(join(cwd, file), source);
      const result = run(
        cli,
        'explore',
        file,
        ...(helper === 'runtime'
          ? ['--runtime', '--title', 'edit']
          : helper
            ? ['--edit-helper', 'editor.fillProfile']
            : []),
        '--run',
        '--write',
        '--json',
      );
      assert.equal(result.status, full ? 3 : 0, result.stderr + result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.baseline, 'passed');
      if (helper === 'runtime') {
        assert.deepEqual(report.trace.fields, report.candidates[0].fields);
        assert.doesNotMatch(result.stdout, /Sam|Oslo|fillProfile/);
      }
      const [pair] = report.results;
      assert.deepEqual(
        pair.orders,
        [0, 1].map((first) => ({
          first,
          serial: 'preserved',
          stale: full ? 'overwritten' : 'preserved',
        })),
      );
      assert.equal(readFileSync(join(cwd, file), 'utf8'), source);
      if (!full) {
        assert.equal(pair.file, undefined);
        continue;
      }
      const replay = run(runner, 'test', pair.file, '--workers=1', '--reporter=json');
      assert.equal(replay.status, 1);
      const { specs } = JSON.parse(replay.stdout).suites[0];
      assert.equal(specs.length, 2);
      for (const spec of specs) assert.match(spec.tests[0].results[0].error.message, /OVERWRITTEN/);
    }
});
