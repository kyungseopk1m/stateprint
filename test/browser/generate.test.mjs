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

test('fresh tabs wait for a delayed text and checkbox pair and refuse radio groups', (t) => {
  const dir = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'playwright.config.mjs'), 'export default { workers: 2, retries: 0 };');
  const spec = `import { test, expect } from 'playwright/test';
    const triggerAutosave = async page => { await page.getByText('Save').click(); };
    test.beforeEach(async ({context}) => {
      await context.route('https://profile.test/', route => route.fulfill({
        contentType: 'text/html',
        body: \`<label>Name <input id="user"></label><button id="expand">Advanced settings</button>
          <label id="options" hidden>Notify <input id="notify" type="checkbox"></label>
          <button id="save">Save</button>
          <script>
            expand.onclick = () => options.hidden = false;
            const record = JSON.parse(localStorage.profile || '["Kim",true]');
            setTimeout(() => { user.value = record[0]; notify.checked = record[1]; user.dataset.loaded = "true"; }, 300);
            save.onclick = () => {
              const latest = JSON.parse(localStorage.profile || '["Kim",true]');
              if (user.value !== record[0]) latest[0] = user.value;
              if (notify.checked !== record[1]) latest[1] = notify.checked;
              localStorage.profile = JSON.stringify(latest);
            };
          </script>\`
      }));
    });
    test('edit', async ({page}) => {
      await page.goto('https://profile.test/');
      await expect(page.getByLabel('Name')).toHaveValue('Kim');
      await page.getByLabel('Name').fill('Sam');
      await page.getByRole('button', { name: 'Advanced settings' }).click();
      await page.getByLabel('Notify').uncheck();
      await triggerAutosave(page);
    });`;
  const delayed = spec.replace(
    'localStorage.profile = JSON.stringify(latest);',
    'setTimeout(() => localStorage.profile = JSON.stringify(latest), 1500);',
  );
  writeFileSync(join(dir, 'hydration.spec.js'), generate(delayed, {}));
  const empty = spec.replace("fill('Sam')", "fill('')");
  writeFileSync(join(dir, 'empty.spec.js'), generate(empty, {}));
  writeFileSync(join(dir, 'ready.spec.js'), generate(empty, { ready: '#user[data-loaded]' }));
  writeFileSync(
    join(dir, 'radio.spec.js'),
    generate(spec.replace('type="checkbox"', 'type="radio"'), {}),
  );
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const run = spawnSync(process.execPath, [cli, 'test', '--reporter=json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 150000,
  });
  assert.equal(run.status, 1, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(
    result.stats.expected,
    8,
    JSON.stringify(
      result.suites.flatMap((suite) =>
        suite.specs
          .filter((s) => !s.ok && /hydration|ready/.test(suite.file))
          .map((s) => [s.title, s.tests[0].results[0].error.message]),
      ),
    ),
  );
  assert.equal(result.stats.unexpected, 8);
  for (const suite of result.suites)
    for (const item of suite.specs) {
      assert.equal(
        item.ok,
        ['hydration.spec.js', 'ready.spec.js'].includes(suite.file),
        suite.file + ' ' + item.title,
      );
      if (!item.ok)
        assert.match(
          item.tests[0].results[0].error.message,
          suite.file === 'empty.spec.js' ? /--ready/ : /independent checkbox/,
        );
    }
});
