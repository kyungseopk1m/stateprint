import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generate } from '../dist/generate.js';

const source = `import {test,expect} from 'playwright/test';
async function fillDetails(tab, data) {
  await tab.getByLabel('Name').fill(data.name);
  await tab.getByLabel('City').fill(data.city);
}
test('edit',async ({page})=>{
  await page.goto('/profile');
  await fillDetails(page,{name:'Ada',city:'York'});
  await page.getByText('Save').click();
});`;
const run = (text) => generate(text, { explore: true, editHelper: 'fillDetails' });
test('keeps source lines and maps individual helper arguments', () => {
  let lines;
  const out = generate(
    source,
    { explore: true, editHelper: 'fillDetails' },
    undefined,
    undefined,
    (x) => {
      lines = x;
    },
  );
  assert.deepEqual(lines, [3, 4]);
  assert.match(out, /page.getByLabel\('Name'\)/);
  assert.doesNotMatch(out, /await fillDetails/);
  assert.match(out, /'Ada'/);
  assert.throws(() => run(source.replace('fillDetails(page,', 'another(page,')));
});
test('refuses partial or ambiguous input helpers', () => {
  for (const bad of [
    source.replace('City', 'Name'),
    source.replace('City', 'Password'),
    source.replace('data.city', 'data.name'),
    source.replace('await tab', 'if(ok) await tab'),
    source.replace('await tab', 'await tab.save(); await tab'),
    source.replace("'Ada'", 'compute()'),
    source.replace('tab.getBy', 'other.getBy'),
    source.replace('tab.getBy', 'tab.delete().getBy'),
    source.replace('fillDetails(page', 'fillDetails(other'),
  ])
    assert.throws(() => run(bad), undefined, bad);
});

test('reads a named dependency without evaluating its module', () => {
  const input = source.replace(
    /async function[\s\S]*?\n}/,
    "import {fillDetails} from './fields';",
  );
  const dependency = {
    specifier: './fields',
    source:
      "throw Error('do not run');\nexport " +
      source.slice(source.indexOf('async function'), source.indexOf("test('edit'")),
  };
  const options = { explore: true, editHelper: 'fillDetails', dependency };
  assert.match(generate(input, options), /page.getByLabel\('City'\)/);
  assert.throws(() => generate(input.replace('./fields', './other'), options));
  assert.throws(() =>
    generate(input, {
      ...options,
      dependency: { ...dependency, source: dependency.source.replace('export ', '') },
    }),
  );
});

test('rejects repeated submissions even when a save separates them', () => {
  const first = source.slice(
    source.indexOf('  await fillDetails'),
    source.indexOf('});', source.indexOf("getByText('Save')")),
  );
  assert.throws(() => run(source.replace(first, first + first)), /exactly once/);
});
test('rejects private fields that cannot be referenced outside the class', () => {
  const input = `import { test,expect } from 'playwright/test';
 class Profile {
 #name;
 async fillProfile(a,b){
 await this.#name.fill(a);
 await this.city.fill(b);
 }
 }
 test('edit',async({page})=>{
 const editor=new Profile(page);
 await editor.fillProfile('Ada','York');
 await editor.save();
 });`;
  assert.throws(() => generate(input, { explore: true, editHelper: 'editor.fillProfile' }));
});

test('maps checkbox operations alongside text without inventing values', () => {
  const input = source.replace(
    "await tab.getByLabel('City')",
    "await tab.getByLabel('Active').check(); await tab.getByLabel('Hidden').uncheck(); await tab.getByLabel('City')",
  );
  let fields;
  generate(input, { explore: true, editHelper: 'fillDetails' }, undefined, undefined, (lines) => {
    fields = lines;
  });
  assert.equal(fields.length, 4);
});

test('CLI checks the sibling import without running it', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { spawnSync } = await import('node:child_process');
  const cwd = mkdtempSync(join(tmpdir(), 'sp-fields-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  writeFileSync(
    join(cwd, 'test.spec.ts'),
    source.replace(/async function[\s\S]*?\n}/, "import {fillDetails} from './fields.js';"),
  );
  writeFileSync(
    join(cwd, 'fields.ts'),
    "throw Error('never execute');\nexport " +
      source.slice(source.indexOf('async function'), source.indexOf("test('edit'")),
  );
  const preview = (file) =>
    spawnSync(
      process.execPath,
      [
        cli,
        'explore',
        'test.spec.ts',
        '--json',
        '--edit-helper',
        'fillDetails',
        '--helper-file',
        file,
      ],
      { cwd, encoding: 'utf8' },
    );
  const result = preview('fields.ts');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).baseline, 'not-run');
  assert.equal(preview('../fields.ts').status, 1);
  writeFileSync(join(cwd, 'fields.js'), '');
  assert.equal(preview('fields.ts').status, 1);
});

test('uses the tab directly for an unmodified private page parameter property', () => {
  const input = `import {test,expect,type Page} from 'playwright/test';
 class Dialog {
 constructor(private page: Page) {}
 async fillName(first:string,last:string) {
 await this.page.getByLabel('First').fill(first);
 await this.page.getByLabel('Last').fill(last);
 }
 async save(){await this.page.getByText('Save').click()}
 }
 test('edit',async({page})=>{
 const editor=new Dialog(page);
 await editor.fillName('Ada','York');
 await editor.save();
 });`;
  const out = generate(input, { explore: true, editHelper: 'editor.fillName' });
  assert.doesNotMatch(out, /spObject\(page\)\.page/);
  assert.match(out, /\[page.getByLabel\('First'\)/);
});
