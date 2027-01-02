import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../dist/generate.js';
import { readOptions } from '../dist/read-helper.js';

const source = `import { test, expect } from '@playwright/test';
test('edit', async ({ page }) => {
  await page.goto('/profile');
  const city = page.getByLabel('City');
  await page.locator('#name').fill('Sam');
  await city.fill('Oslo');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(city).toHaveValue('Oslo');
  await removeFixture();
});`;

function generateCli(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'generate', ...args], { cwd: dir, encoding: 'utf8' });
  return { dir, run };
}

test('generate only parses, defaults to preview and refuses overwrites', (t) => {
  const { dir, run: invoke } = generateCli(t);
  const file = join(dir, 'people.spec.ts');
  const out = join(dir, 'people.stateprint.spec.ts');
  const input = "throw new Error('Do not execute the source');\n" + source;
  writeFileSync(file, input);
  const run = (...args) => invoke(file, ...args);
  assert.equal(run().status, 0);
  assert.equal(existsSync(out), false);
  assert.equal(run('--dry-run', '--write').status, 1);
  assert.equal(existsSync(out), false);
  const saved = run('--write', '--cleanup', 'removeFixture');
  assert.equal(saved.status, 0, saved.stderr);
  const code = readFileSync(out, 'utf8');
  assert.match(code, /finally \{\s*await removeFixture\(\);/);
  assert.doesNotMatch(code, /toHaveValue/);
  assert.equal(run('--write').status, 1);
  assert.equal(readFileSync(out, 'utf8'), code);
  assert.equal(readFileSync(file, 'utf8'), input);
});

test('generate preserves spec suffixes and rejects generated inputs and explore flags', (t) => {
  const { dir, run } = generateCli(t);
  for (const suffix of ['test.js', 'e2e.ts']) {
    const file = 'profile.edit.' + suffix;
    const output = 'profile.edit.stateprint.' + suffix;
    writeFileSync(join(dir, file), source);
    const result = run(file, '--write');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(dir, output)));
    assert.match(run(output).stderr, /Expected a \.spec/);
  }
  for (const flag of ['--dom', '--project=chromium', '--read-helper=loadProfile']) {
    const result = run('profile.edit.test.js', flag);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /require explore/);
  }
});

test('selects one title and resolves direct page selectors and a custom button', () => {
  const spec =
    source
      .replace("page.locator('#name').fill(", "page.fill('#name', ")
      .replace("page.getByRole('button', { name: 'Save' }).click()", "page.click('#commit')") +
    "\ntest('other', async ({ page }) => { await page.goto('/other'); });";
  assert.throws(() => generate(spec, {}), /title/);
  const code = generate(spec, { title: 'edit', save: '#commit' });
  assert.match(code, /page\.locator\('#name'\)/);
  assert.doesNotMatch(code, /'other'|removeFixture/);
});

test('rejects unsupported input rather than guessing', () => {
  for (const invalid of [
    source + source,
    source.replace('#name', '#password'),
    source.replace('Save', 'Cancel'),
    source.replace('await city.fill', "await page.locator('#name').fill"),
    source.replace('await city.fill', 'await page.waitForTimeout(1); await city.fill'),
    source.replace("'Sam'", 'getValue()'),
    source.replace('async ({ page })', 'async ({ form })'),
    source.replace("test('edit'", "test.only('edit'"),
    source.slice(0, -5),
  ])
    assert.throws(() => generate(invalid, {}));
  assert.throws(() => generate(source, { cleanup: 'unknown' }), /cleanup/);
});

test('declines common credential, creation, modal and per-page setup patterns', () => {
  for (const spec of [
    source.replace('City', 'API key'),
    source.replace('#name', '#pwd'),
    source.replace('#name', '#pin'),
    source.replace('/profile', '/profile/new'),
    source.replace('const city', "await page.getByText('Edit').click(); const city"),
    source.replace('const city', "await page.route('**', mock); const city"),
    source
      .replace('const city', 'const v = process.env.ADMIN_PASSWORD; const city')
      .replace("'Sam'", 'v'),
    source + "\nadminTest('unrelated', async () => {});",
  ])
    assert.throws(() => generate(spec, {}));
  assert.throws(
    () =>
      generate(source.replace('removeFixture()', 'removeFixture(later)'), {
        cleanup: 'removeFixture',
      }),
    /Cleanup arguments/,
  );
});

test('rejects a local name used by the generated editor visit', () => {
  const spec = source.replace('const city', 'const spVisit = page.url(); const city');
  assert.throws(() => generate(spec, {}), /conflict with generated names/);
});

test('rebinds the save button and supports focus, clear and constant text between edits', () => {
  const spec = source
    .replace('const city', "const commit = page.getByText('Save'); const city")
    .replace(
      "await city.fill('Oslo');",
      "const target = 'Oslo'; await city.clear(); await city.fill(target);",
    )
    .replace(
      "await page.locator('#name').fill",
      "await page.locator('#name').click(); await page.locator('#name').fill",
    )
    .replace("page.getByRole('button', { name: 'Save' }).click()", 'commit.click()');
  const out = generate(spec, {});
  assert.match(out, /const target = 'Oslo';/);
  assert.match(out, /spSave = async .*page.getByText\('Save'\).click/);
  assert.doesNotMatch(out, /commit.click|city.clear/);
});

test('the first save can mix text and checkbox edits and reports omissions', () => {
  const spec = source.replace(
    "await city.fill('Oslo');",
    `
    await page.getByRole('checkbox', { name: 'Notify' }).uncheck();
    await page.check('#newsletter');`,
  );
  const warnings = [];
  const out = generate(spec, {}, (warning) => warnings.push(warning));
  assert.match(out, /spChecks = \[false, true\]/);
  assert.match(out, /spChanges = \['Sam', false\]/);
  assert.doesNotMatch(out, /newsletter/);
  assert.match(warnings[0], /first two/);
  assert.throws(() => generate(spec.replace('newsletter', 'password'), {}), /credential/);
  assert.throws(() => generate(spec.replace('checkbox', 'radio'), {}), /Radio/);
});

test('reopens advanced settings on fresh reads and honors a page save helper', () => {
  const spec = source
    .replace(
      'await city.fill',
      `
    await page.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'English' }).click();
    await page.getByRole('button', { name: 'Advanced options' }).click();
    await city.fill`,
    )
    .replace("page.getByRole('button', { name: 'Save' }).click()", 'triggerAutosave(page)');
  const out = generate(spec, {});
  assert.match(out, /spReveal = async .*Advanced options/);
  assert.match(out, /await spReveal\(tab\)/);
  assert.match(out, /spSave = async .*triggerAutosave\(page\)/);
  assert.doesNotMatch(out, /English/);
  assert.throws(() => generate(spec.replace('Advanced options', 'Delete'), {}));
  assert.throws(() =>
    generate(spec.replace('triggerAutosave(page)', 'commit(page, id)'), { save: 'commit' }),
  );
  assert.match(
    generate(spec.replace('triggerAutosave', 'commit'), { save: 'commit' }),
    /await commit\(page\)/,
  );
});

test('unwraps a single edit step without copying later steps or mixing separate saves', () => {
  const spec = source
    .replace("const city = page.getByLabel('City');", "await test.step('edit', async () => {")
    .replace('city.fill', "page.getByLabel('City').fill")
    .replace('await expect(city)', '}); await expect(city)');
  assert.doesNotMatch(generate(spec, {}), /test\.step/);
  assert.throws(() =>
    generate(spec.replace("step('edit', async ()", "step('edit', async (ctx)"), {}),
  );
  assert.throws(() =>
    generate(source.replace('await city.fill', "await page.click('#save'); await city.fill"), {}),
  );
  assert.throws(() =>
    generate(
      source.replace('await city.fill', "await page.getByText('Next').click(); await city.fill"),
      {},
    ),
  );
  assert.throws(() => generate(source.replace("test('edit'", "test('Create user'"), {}));
});

test('prefers the real save button over options and keeps outer constants in an edit step', () => {
  const step = source
    .replace("test('edit'", "test('Add details to profile'")
    .replace('await page.goto', 'await page.evaluate(() => localStorage.clear()); await page.goto')
    .replace('await page.locator', "await test.step('edit', async () => { await page.locator")
    .replace('await expect(city)', '}); await expect(city)')
    .replace(
      "await page.getByRole('button'",
      `
      await page.getByRole('combobox', { name: 'Update interval' }).click();
      await page.getByRole('option', { name: 'Apply monthly' }).click();
      await page.getByRole('button'`,
    );
  const code = generate(step, {});
  assert.match(code, /const spSave = async .*name: 'Save'/);
  assert.doesNotMatch(code, /Update interval|Apply monthly/);
  assert.throws(
    () => generate(source.replace("city.fill('Oslo')", "page.check('input[type=radio]')"), {}),
    /Radio/,
  );
});

test('keeps multi-step setup out of read tabs and requires an explicit safe reopen button', () => {
  const wizard =
    "const setup = async page => { await page.getByRole('button', { name: 'Continue' }).click(); };\n" +
    source.replace("await page.goto('/profile');", 'await setup(page);');
  assert.throws(() => generate(wizard, {}), /step/);
  const declared = wizard.replace('const setup = async page =>', 'async function setup(page)');
  assert.throws(() => generate(declared, {}), /step/);
  assert.throws(() => generate(wizard, { reopen: 'Continue' }), /button/);
  assert.throws(() => generate(wizard, { reopen: 'Edit' }), /step/);
  const reload = source.replace(
    'await removeFixture();',
    "await page.reload(); await page.getByRole('button', { name: 'Edit profile' }).click();",
  );
  assert.throws(() => generate(reload, {}), /reopen/);
  const code = generate(reload, { reopen: 'Edit profile' });
  assert.match(
    code,
    /await tab.getByRole\("button", \{ name: "Edit profile", exact: true \}\).click/,
  );
});

test('a disabled-state assertion can precede a localized save button', () => {
  const input = source
    .replace(
      'const city',
      "test.setTimeout(25000); const saveButton = page.getByText('Enregistrer'); const city",
    )
    .replace(
      "await page.getByRole('button', { name: 'Save' }).click();",
      'await expect(saveButton).not.toBeDisabled(); await saveButton.click();',
    );
  assert.match(generate(input, {}), /spSave = async .*Enregistrer/);
  assert.throws(() => generate(input.replace('expect(saveButton)', 'expect(city)'), {}));
});

test('generated TypeScript works with unchecked indexed access enabled', (t) => {
  const dir = mkdtempSync(join(process.cwd(), 'test-results-cli-types-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = source.replace('@playwright/test', 'playwright/test');
  const mixed = input.replace("await city.fill('Oslo')", 'await city.uncheck()');
  const typed =
    "async function openEditor(page: import('playwright/test').Page) {}\n" +
    input.replace(
      'const city = page.',
      "await openEditor(page); const form = page.locator('form'); const city = form.",
    );
  const stored =
    "const fetchRow = (request: import('playwright/test').APIRequestContext) => request.get('/profile');\n" +
    mixed.replace('{ page }', '{ page, request }');
  const object = `class Editor {
    constructor(readonly page: import('playwright/test').Page) {}
    get city() { return this.page.getByLabel('City'); }
    save() { return this.page.getByText('Save').click(); }
  }
` + input
    .replace("const city = page.getByLabel('City');", 'const editor = new Editor(page);')
    .replace('city.fill', 'editor.city.fill')
    .replace("page.getByRole('button', { name: 'Save' }).click()", 'editor.save()');
  const files = [input, mixed, input, mixed, input, mixed, typed, stored, object].map((text, i) => {
    const file = join(dir, 'example' + i + '.ts');
    writeFileSync(
      file,
      i < 2
        ? generate(text, {})
        : generate(
            text,
            i === 6
              ? { explore: true, reopenHelper: 'openEditor', editLine: 6 }
              : i === 7
                ? { explore: true, reader: readOptions('fetchRow', 'name,enabled', 'request') }
                : { explore: true },
            undefined,
            {
              indices: [0, 1],
              cases: [{ first: 0, stale: true }],
              record: i < 4,
            },
          ),
    );
    return file;
  });
  const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      '--strict',
      '--skipLibCheck',
      '--noUncheckedIndexedAccess',
      '--noEmit',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      ...files,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('explore previews all literal tests without executing source and requires a single target', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'profile.spec.ts');
  const three = source.replace(
    'await city.fill',
    "await page.getByLabel('Region').fill('East');\n  await city.fill",
  );
  writeFileSync(
    file,
    "throw new Error('do not execute');\n" +
      three +
      '\n' +
      source.slice(source.indexOf('test(')).replace("'edit'", "'second'"),
  );
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'explore', file, '--json', ...args], { encoding: 'utf8' });
  const preview = run();
  assert.equal(preview.status, 0);
  const { candidates, baseline } = JSON.parse(preview.stdout);
  assert.equal(baseline, 'not-run');
  assert.deepEqual(
    candidates.map((c) => c.fields.length),
    [3, 2],
  );
  assert.match(candidates[0].warnings[0], /isolates one pair/);
  assert.equal(run('--write').status, 1);
  assert.match(run('--run').stderr, /--title/);
  assert.equal(run('--title', 'unknown').status, 2);
  const selected = generate(three, { explore: true }, undefined, {
    indices: [1, 2],
    cases: [{ first: 1, stale: true }],
    record: false,
  });
  assert.match(selected, /Region/);
  assert.doesNotMatch(selected, /#name|annotations/);
  writeFileSync(
    file,
    three.replace(
      'await city.fill',
      "await page.locator('#zip').fill('123'); await page.locator('#country').fill('NO'); await city.fill",
    ),
  );
  assert.equal(run().status, 2);
});

test('explore rebinds a local locator factory and an explicitly selected save helper', () => {
  const input =
    "const section = (page) => page.locator('main');\n" +
    source
      .replace('const city = page.', 'const user = getUser(); const city = section(page).')
      .replace("page.getByRole('button', { name: 'Save' }).click()", 'commit(page, user)');
  assert.throws(() => generate(input, { explore: true }));
  const options = { explore: true, save: 'commit' };
  assert.throws(() => generate(input.replace('getUser()', "page.locator('form')"), options));
  assert.throws(() => generate(input.replace("'edit'", "'should create profile'"), options));
  assert.match(generate(input, options), /spSave = async .*commit\(page, user\)/);
  assert.throws(() => generate(input.replace("'edit'", "'publishes a conversation'"), options));
  assert.throws(() =>
    generate(input.replace('commit(page, user)', 'commit(page, getUser())'), options),
  );
});

test('explore resolves constant locator chains on the tab being edited', () => {
  const scoped = source
    .replace(
      'const city = page.',
      "const root = page.locator('main'); const form = root.getByRole('form').first(); const city = form.",
    )
    .replace("page.locator('#name')", "form.locator('#name')")
    .replace("page.getByRole('button'", "form.getByRole('button'");
  const options = { explore: true };
  assert.throws(() => generate(scoped, {}));
  const text = generate(scoped, options);
  assert.match(
    text,
    /spSave = async .*page\.locator\('main'\)\.getByRole\('form'\)\.first\(\)\.getByRole\('button'/,
  );
  assert.match(text, /spFields = .*first\(\)\.getByLabel\('City'\)/);
  for (const bad of [
    "other.locator('main')",
    'page.locator(dynamic())',
    "page.locator('main').filter({has: inner})",
    'form',
    "page.evaluate('main')",
    "page.locator('#password')",
  ]) {
    assert.throws(() => generate(scoped.replace("page.locator('main')", bad), options));
  }
});

test('only removed tests can contain unrelated per-page setup', () => {
  const hook = "await page.route('/data', handler);";
  const sibling = "test('second', async ({page}) => {" + hook + '});';
  const group =
    "test.describe.serial('profiles',()=>{" +
    source.slice(source.indexOf('test(')) +
    sibling +
    '});';
  const options = { explore: true, title: 'edit' };
  assert.doesNotMatch(generate(group, options), /route|second'/);
  assert.throws(() => generate(source + sibling, { title: 'edit' }), /page-specific/);
  assert.throws(
    () => generate(group.replace('await page.goto', hook + 'await page.goto'), options),
    /page-specific/,
  );
  assert.throws(
    () => generate('test.beforeEach(async ({page})=>{' + hook + '});' + group, options),
    /page-specific/,
  );
  assert.throws(
    () => generate('async function configure(page){' + hook + '}' + group, options),
    /page-specific/,
  );
});

test('explore suggests a later edit but requires opt-in before repeating setup', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-hint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'user.spec.ts');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'explore', file, '--json', ...args], { encoding: 'utf8' });
  const edited = source
    .replace(
      'const city',
      "await page.locator('#name').fill('Bad value'); await saveProfile(page);\n  const city",
    )
    .replace("page.getByRole('button', { name: 'Save' }).click()", 'saveProfile(page)');
  writeFileSync(file, edited);
  const report = JSON.parse(run('--run').stdout);
  assert.equal(report.status, 'unsupported');
  assert.equal(report.baseline, 'not-run');
  assert.deepEqual(report.candidates[0].hint, { editLine: 6, save: 'saveProfile' });
  assert.doesNotMatch(JSON.stringify(report), /Bad value|#name/);
  assert.equal(run('--edit-line', '6').status, 2);
  assert.equal(run('--edit-line', '6', '--save', 'saveProfile').status, 0);
  assert.equal(run('--edit-line', '3', '--save', 'saveProfile').status, 2);
  for (const line of ['0', '1.5', '-1', '1e1', '9007199254740992']) {
    assert.match(run('--edit-line=' + line).stderr, /positive line/);
  }
  assert.equal(run('--reopen-helper', 'submit').status, 1);
  for (const option of ['--edit-line=', '--reopen-helper='])
    assert.match(run(option).stderr, /cannot be empty/);
  assert.equal(run('--reopen-helper', 'openA', '--reopen', 'Edit').status, 1);
  const options = { explore: true, editLine: 6, save: 'saveProfile' };
  assert.match(generate(edited, options), /Bad value/);
  writeFileSync(
    file,
    source.replace("page.getByRole('button', { name: 'Save' }).click()", 'saveProfile(page)'),
  );
  assert.deepEqual(JSON.parse(run().stdout).candidates[0].hint, { save: 'saveProfile' });
  assert.throws(() => generate(edited.replace('#name', '#password'), options), /sensitive/);
  assert.throws(() => generate(edited.replace('/profile', '/profile/new'), options));
  assert.throws(() => generate(edited.replace("fill('Sam');\n", "fill('Sam');"), options));
});

test('reopening repeats exactly one named helper on a fresh tab', () => {
  const setup = 'await openEditor(page);';
  const input = source.replace('const city', setup + ' const city');
  const options = { explore: true, reopenHelper: 'openEditor' };
  const code = generate(input, options);
  assert.match(code, /await tab.goto\(spURL\);\s*await openEditor\(tab\);/);
  for (const invalid of [
    source,
    source.replace('await removeFixture();', setup),
    input.replace(setup, setup + setup),
    input.replace(setup, 'await openEditor(page, user);'),
  ])
    assert.throws(() => generate(invalid, options), /reopen helper/);
});

test('a parent locator cannot turn a preview into a save or supply a page-bound helper argument', () => {
  const options = { explore: true };
  const input = source
    .replace(
      'const city',
      "const form = page.locator('#update-form'); const button = form.getByText('Preview'); const city",
    )
    .replace("page.getByRole('button', { name: 'Save' })", 'button');
  assert.throws(() => generate(input, options));
  assert.throws(() => generate(input, { ...options, save: 'update' }));
  assert.throws(() =>
    generate(
      input.replace("getByText('Preview')", "getByRole('combobox', {name:'Save'})"),
      options,
    ),
  );
  const helper = input.replace('button.click()', 'saveProfile(page, button)');
  assert.throws(() => generate(helper, { ...options, save: 'saveProfile' }));
});

test('explore can reuse a dialog opener around one test step', () => {
  const spec = source
    .replace("const city = page.getByLabel('City');", "await test.step('edit', async () => {")
    .replace('city.fill', "page.getByLabel('City').fill")
    .replace('await expect(city)', '}); await expect(city)');
  for (const at of ['await test.step', 'await page.locator']) {
    const text = generate(spec.replace(at, 'await openDialog(page); ' + at), {
      explore: true,
      reopenHelper: 'openDialog',
    });
    assert.match(text, /await openDialog\(tab\);/);
  }
});

test('a helper hint keeps the line when omitting it selects earlier invalid inputs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-hint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'validation.spec.ts');
  writeFileSync(
    file,
    `import {test, expect} from 'playwright/test';
test('edit',async ({page})=>{
 await page.goto('/demo');
 await page.getByLabel('Name').click();
 await page.getByLabel('Name').fill('bad');
 await page.getByLabel('City').click();
 await page.getByLabel('City').fill('bad');
 await saveProfile(page);
 await page.getByLabel('Name').fill('Sam');
 await page.getByLabel('City').fill('Oslo');
 await saveProfile(page);
});
`,
  );
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    JSON.parse(
      spawnSync(process.execPath, [cli, 'explore', file, '--json', ...args], { encoding: 'utf8' })
        .stdout,
    ).candidates[0];
  assert.deepEqual(run().hint, { editLine: 9, save: 'saveProfile' });
  assert.deepEqual(run('--save', 'saveProfile').fields, [5, 7]);
  assert.deepEqual(run('--save', 'saveProfile', '--edit-line', '9').fields, [9, 10]);
});
