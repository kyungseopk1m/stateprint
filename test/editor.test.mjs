import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../dist/generate.js';

const input = [
  "import { test, expect } from './fixtures';",
  "test('edit', async ({ page }) => {",
  'const item = await seed();',
  'const editor = new DetailsPage(page);',
  'await editor.open(item.id);',
  'const name = editor.name;',
  "await name.fill('Alice');",
  "await editor.section().getByLabel('City', { exact: true }).fill('Paris');",
  'await editor.save();',
  '});',
].join('\n');
const opts = { explore: true, reopenHelper: 'editor.open' };
const probe = { indices: [0, 1], cases: [{ first: 0, stale: true }], record: true };
const render = (source, options = opts) => generate(source, options, undefined, probe);

test('uses the same instance for opening, both fields and the save within each tab', () => {
  const out = render(input);
  assert.match(out, /new WeakMap\(\[\[spOriginal, editor\]\]\)/);
  assert.match(out, /spObjects.set\(tab, new DetailsPage\(tab\)\);/);
  assert.match(out, /await spObject\(tab\).open\(item.id\)/);
  assert.match(out, /spObject\(page\).name, spObject\(page\).section\(\).getByLabel/);
  assert.match(out, /await spObject\(page\).save\(\)/);
  assert.match(out, /field.page\(\) !== page/);
  assert.equal(out.match(/seed\(\)/g).length, 1);
  assert.throws(() => generate(input, {}));
  for (const save of ['save_button.click()', 'saveNameButton().click()', 'clickUpdate()']) {
    const code = render(input.replace('editor.save()', 'editor.' + save));
    assert.ok(code.includes('await spObject(page).' + save));
  }
});

test('supports a factory, a page helper and an explicitly selected namespaced action', () => {
  const src = input
    .replace('new DetailsPage(page)', 'detailsDriver(page, item.id)')
    .replace('await editor.open(item.id);', 'await openEditor(page, item.id);');
  const out = render(src.replace('editor.save()', 'saveItem(page, item.id)'), {
    explore: true,
    save: 'saveItem',
    reopenHelper: 'openEditor',
  });
  assert.match(out, /spObjects.set\(tab, detailsDriver\(tab, item.id\)\)/);
  assert.match(out, /await openEditor\(tab, item.id\);/);
  assert.match(out, /await saveItem\(page, item.id\);/);
  assert.match(
    render(input.replace('editor.save()', 'forms.save(page)'), { ...opts, save: 'forms.save' }),
    /await forms.save\(page\);/,
  );
});

test('binds an explicitly named fixture from the original test import', () => {
  const fixture = input
    .replace('{ page }', '{ authedPage: page, editor }')
    .replace('const editor = new DetailsPage(page);', '');
  assert.throws(() => render(fixture));
  for (const name of ['detailsDriver', 'new:DetailsPage']) {
    const out = render(fixture, { ...opts, pageObject: 'editor=' + name });
    assert.match(out, /import \{ (detailsDriver|DetailsPage) as spFactory \} from '.\/fixtures'/);
    assert.ok(out.includes(name.startsWith('new:') ? 'new spFactory(tab)' : 'spFactory(tab)'));
    assert.ok(out.includes('authedPage: page, editor'));
  }
  assert.throws(() => render(fixture, { ...opts, pageObject: 'other=otherDriver' }));
  assert.throws(() =>
    render(fixture.replace('import { test,', 'import { base,'), {
      ...opts,
      pageObject: 'editor=detailsDriver',
    }),
  );
});

test('never carries a fixture locator or another tab into a save', () => {
  const options = { ...opts, pageObject: 'editor=detailsDriver' };
  const fixture = input.replace('{ page }', '{ page, editor, context }');
  for (const value of ['editor.dialog()', 'await context.newPage()', 'editor.name']) {
    const src = fixture.replace(
      'const editor = new DetailsPage(page);',
      'const other = ' + value + '; const arg = other;',
    );
    assert.throws(() => render(src.replace('editor.save()', 'editor.save(arg)'), options));
    assert.throws(() =>
      render(src.replace('editor.save()', 'saveItem(page, arg)'), {
        ...options,
        save: 'saveItem',
      }),
    );
  }
});

test('rejects dynamic, mixed-tab, destructive and ambiguous bindings', () => {
  for (const bad of [
    input.replace('DetailsPage(page)', 'DetailsPage(other)'),
    input.replace('DetailsPage(page)', 'DetailsPage(page, getId())'),
    input.replace('DetailsPage(page)', 'DetailsPage(page, page.url())'),
    input.replace('editor.name', 'editor.delete().name'),
    input.replace('editor.name', 'editor.field(getLabel())'),
    input.replace('editor.section()', 'other.section()'),
    input.replace('item.id', 'page.locator("form")'),
    input.replace('item.id', 'getRecord()'),
    input.replace('editor.save()', 'editor.saveAndDeleteButton.click()'),
    input.replace('editor.save()', 'editor.save(other)'),
    input.replace('editor.save()', 'editor.open(item.id)'),
    input.replace('editor.save()', 'editor.cancelButton.click()'),
    input.replace('const name', 'await editor.open(item.id);const name'),
    input.replace('const name', 'await editor.open(getRecord());const name'),
    input.replace('const name', 'if (again) await editor.open(item.id);const name'),
    input.replace('editor.save()', 'forms.save(page)'),
    input.replace('const item', 'const spObject = 1; const item'),
  ])
    assert.throws(() => render(bad), undefined, bad);
});

const dialog = [
  "import {test,expect} from './fixtures';",
  "const nameInput = (root) => root.getByLabel('Name');",
  "test('update the form', async ({page})=>{",
  'const dialog = await openEditor(page);',
  "await nameInput(dialog).fill('Alice');",
  "await dialog.getByLabel('City').fill('Paris');",
  'const response = await saveAndWait(page, dialog);',
  'expect(response.status).toBe(200);',
  '});',
].join('\n');

test('a returned dialog is recreated once per tab and the save response is discarded', () => {
  const opts = { explore: true, save: 'saveAndWait', reopenHelper: 'openEditor' };
  const out = render(dialog, opts);
  assert.match(out, /spObjects.set\(tab, await openEditor\(tab\)\);/);
  assert.match(out, /nameInput\(spObject\(page\)\)/);
  assert.match(out, /await saveAndWait\(page, spObject\(page\)\)/);
  assert.doesNotMatch(out, /response/);
  assert.throws(() => render(dialog.replace("'Name'", "'Password'"), opts), /credential/);
  assert.throws(() => render(dialog.replace('root.getByLabel', 'page.getByLabel'), opts));
  assert.throws(() =>
    render(dialog.replace('saveAndWait(page, dialog)', 'saveAndWait(page, missing)'), opts),
  );
  assert.throws(() => render(dialog, { explore: true, save: 'saveAndWait' }));
});

test('preview suggests the full dialog command without loading a spec', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-editor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.e2e.ts');
  const source = "throw Error('must not run');\n" + dialog;
  writeFileSync(path, source);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'explore', path, '--json', ...args], { encoding: 'utf8' });
  const report = JSON.parse(run().stdout);
  assert.deepEqual(report.candidates[0].hint, { save: 'saveAndWait', reopenHelper: 'openEditor' });
  assert.equal(report.baseline, 'not-run');
  assert.equal(run('--reopen-helper', 'openEditor', '--save', 'saveAndWait').status, 0);
  for (const bad of ['dialog=make()', 'page.foo=driver', 'dialog=new:X()', 'dialog=a;b'])
    assert.equal(run('--page-object', bad).status, 1);
  assert.equal(readFileSync(path, 'utf8'), source);
});
