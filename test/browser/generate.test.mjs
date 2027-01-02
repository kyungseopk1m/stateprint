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
  for (const mode of ['patch', 'full', 'lag', 'hydrate', 'mount']) {
    const source = `import { test, expect } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server, delayed;
      test.beforeEach(async ({context}) => {
        server = await startProfile();
        if ('${mode}' === 'full') {
          await context.route(server.baseURL + '/?full', async route => {
            const response = await route.fetch();
            if (server.writes[1]?.city === 'London') {
              const slow = '<script>for (const el of document.querySelectorAll("input")) {' +
                'const label = el.parentElement; el.remove(); el.value = "";' +
                'setTimeout(() => label.append(el), 700);' +
                'setTimeout(() => el.value = el.defaultValue, 1500); }</script>';
              return route.fulfill({ response, body: await response.text() + slow });
            }
            if (server.writes[1]?.name !== 'Lee') return route.fulfill({ response });
            const stall = '<script>setTimeout(() => document.querySelector("input").remove(), 600)</script>';
            await route.fulfill({ response, body: await response.text() + stall });
          });
          return;
        }
        if ('${mode}' === 'patch') return;
        delayed = true;
        let previous;
        await context.route(server.baseURL + '/', async route => {
          const response = await route.fetch();
          if (server.writes.length !== 2) return route.fulfill({ response });
          const firstRead = delayed;
          delayed = false;
          const html = await response.text();
          const body = 'city' in server.writes[1]
            ? html.replace('value="Sam"', 'value="Lee"')
            : html.replace('value="Oslo"', 'value="London"');
          if ('${mode}' === 'mount') {
            const freshOnly = 'name' in server.writes[1];
            if (freshOnly && firstRead) return route.fulfill({ response, body });
            const mount = '<script>const fields = [...document.querySelectorAll("input")];' +
              'fields.forEach(el => el.remove());' +
              'setTimeout(() => { document.querySelectorAll("label").forEach((label, i) => label.append(fields[i]));' +
              'setTimeout(() => { fields[0].value = "Sam"; fields[1].value = "Oslo"; }, 500); }, ' +
              (freshOnly ? 2350 : 2600) + ');</script>';
            return route.fulfill({ response, body: (freshOnly ? html : body) + mount });
          }
          if ('${mode}' === 'lag' && firstRead) {
            previous = route.request().frame().page();
            return route.fulfill({ response, body });
          }
          if (previous) {
            await previous.evaluate(() => document.querySelector('input').remove());
            previous = undefined;
          }
          if ('${mode}' === 'hydrate' && !firstRead)
            await new Promise(resolve => setTimeout(resolve, 4000));
          const delay = '${mode}' === 'lag' ? 1300 : 2500;
          const hydrate = '<script>setTimeout(() => {' +
            'document.querySelector("[name=name]").value = "Sam";' +
            'document.querySelector("[name=city]").value = "Oslo";' +
            '}, ' + delay + ')</script>';
          await route.fulfill({ response, body: body + hydrate });
        });
      });
      test.afterEach(async () => {
        server.close();
        expect(server.writes).toHaveLength(2);
        if (['lag', 'hydrate', 'mount'].includes('${mode}')) expect(delayed).toBe(false);
      });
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
    timeout: 150000,
  });
  assert.equal(res.status, 1, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.stats.expected, 18, res.stdout.slice(-1600));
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
  const delayed = spec
    .replace('}, 300);', '}, record[0] === "Sam" && record[1] ? 1800 : 300);')
    .replace(
      'localStorage.profile = JSON.stringify(latest);',
      'setTimeout(() => localStorage.profile = JSON.stringify(latest), localStorage.profile ? 2400 : 1500);',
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

test('generated storage checks detect writes hidden by a cached editor', t => {
  const cwd = mkdtempSync(join(process.cwd(), 'test-results-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
  const runner = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  for (const mode of ['editor', 'stored', 'preserved', 'wrong']) {
    const file = mode + '.spec.js';
    writeFileSync(join(cwd, file), `import { test, expect } from 'playwright/test';
      import { startProfile } from '../examples/playwright/profile.mjs';
      let server, firstRead;
      test.beforeEach(async ({ context }) => {
        firstRead = undefined;
        server = await startProfile('${mode}' === 'preserved' ? 'save' : 'full');
        await context.route(server.baseURL + '/', async route => {
          const response = await route.fetch();
          if (server.writes.length !== 2) return route.fulfill({ response });
          const body = (await response.text()).replace('value="Lee"', 'value="Sam"')
            .replace('value="London"', 'value="Oslo"');
          await route.fulfill({ response, body });
        });
      });
      test.afterEach(async () => {
        server.close();
        expect(server.writes).toHaveLength('${mode}' === 'wrong' ? 0 : 2);
      });
      async function readProfile(request) {
        const data = await (await request.get(server.baseURL + '/profile')).json();
        if ('${mode}' === 'stored' && server.writes.length === 2) {
          firstRead ??= performance.now();
          if (performance.now() - firstRead < 1000)
            return { id: 1, data: { name: 'Sam', city: 'Oslo' } };
        }
        return { id: 1, data };
      }
      test('profile', async ({ page, request }) => {
        const id = ${mode === 'wrong' ? 2 : 1};
        await page.goto(server.baseURL);
        await page.getByLabel('Name').fill('Sam');
        await page.getByLabel('City').fill('Oslo');
        await page.getByText('Save').click();
        expect(await readProfile(request)).toMatchObject({ id, data: { city: 'Oslo', name: 'Sam' } });
      });`);
    const flags = mode === 'editor' ? [] : mode === 'wrong'
      ? ['--read-helper', 'readProfile', '--read-args', 'request', '--read-fields', 'data.name,data.city', '--read-id', 'id=id']
      : ['--infer-read'];
    const result = spawnSync(process.execPath, [cli, 'generate', file, '--write', ...flags], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const run = spawnSync(process.execPath, [runner, 'test', 'stateprint.spec.js', '--workers=2', '--reporter=json'], {
    cwd, encoding: 'utf8', timeout: 90000,
  });
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.stats.expected, 10);
  assert.equal(report.stats.unexpected, 6);
  for (const suite of report.suites) {
    for (const spec of suite.specs) {
      const wrong = suite.file.startsWith('wrong.');
      const lost = suite.file.startsWith('stored.') && spec.title.includes('stale');
      const result = spec.tests[0].results[0];
      assert.equal(spec.ok, !wrong && !lost, suite.file + ' ' + spec.title);
      if (!spec.ok) {
        assert.equal(result.errors.length, 1);
        assert.match(result.error.message, wrong ? /READ_ID_MISMATCH/ : /OVERWRITTEN \(confirmation\)/);
      }
    }
  }
});
