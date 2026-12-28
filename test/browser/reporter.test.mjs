import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Playwright resolves the reporter and discovers nested edits without printing inputs', (t) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = mkdtempSync(join(root, 'test-results-cli-reporter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(root, join(dir, 'node_modules/stateprint'), 'junction');
  writeFileSync(join(dir, 'playwright.config.cjs'), 'module.exports = { workers: 1, retries: 0 };');
  writeFileSync(
    join(dir, 'profile.spec.js'),
    `
    const { test } = require('playwright/test');
    async function edit(page) {
      await page.locator('#first-private').fill('secret-value');
      await page.locator('#second-private').fill('other-value');
    }
    test('private test title', async ({page})=>{
      await page.setContent('<input id="first-private"><input id="second-private"><button>Save</button>');
      await test.step('private step', () => edit(page));
      await page.getByRole('button', {name:'Save'}).click();
    });
    test('create a new entry', async ({page})=>{
      await page.setContent('<input id="first-private"><input id="second-private"><button>Save</button>');
      await edit(page);
      await page.getByText('Save').click();
    });
  `,
  );
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const run = spawnSync(process.execPath, [cli, 'test', '--reporter=stateprint/reporter'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /secret-value|other-value|private|#first|#second/);
  const lines = run.stdout
    .split('\n')
    .filter((l) => l.startsWith('stateprint '))
    .map((l) => JSON.parse(l.slice(11)));
  assert.deepEqual(
    lines.map((r) => r.status),
    ['save', 'none'],
  );
  assert.equal(lines[0].segments[0].fields.length, 2);
  assert.equal(lines[0].segments[0].at.file, 'profile.spec.js');
});
