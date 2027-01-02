import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { generate, titles } from '../dist/generate.js';

const source = (tail) =>
  [
    "import { test, expect } from '@playwright/test';",
    "import { api, readItem, saveItem } from './helpers';",
    "test('edit', async ({page, request}) => {",
    'const user = await api.seed();',
    "const name = 'local-only';",
    "await page.fill('#name', name);",
    "await page.getByLabel('City').fill('Kyoto');",
    "await page.click('#save');",
    tail,
    '});',
  ].join('\n');

function infer(text) {
  let hint;
  generate(text, { explore: true }, undefined, undefined, (_, mapping) => {
    hint = mapping;
  });
  return hint;
}

const read = 'api.getUser(request, user.id)';
const assertion =
  'expect(await ' + read + ").toMatchObject({data:{id:user.id,city:'Kyoto',title:name}});";
const expected = {
  helper: 'api.getUser',
  args: ['request', 'user.id'],
  fields: ['data.title', 'data.city'],
  id: { path: 'data.id', expected: 'user.id' },
};

test('tracks a nested result, shorthand properties, a response and a poll', () => {
  for (const tail of [
    assertion,
    'await expect.poll(() => ' +
      read +
      ").toEqual({data:{title:'local-only',city:'Kyoto',id:user.id}});",
    'const res = await ' +
      read +
      '; const saved = (await res.json()).data;' +
      "expect(saved['city']).toBe('Kyoto'); expect(saved.id).toEqual(user.id); expect(saved.title).toStrictEqual(name);",
  ])
    assert.deepEqual(infer(source(tail)), expected);
  assert.deepEqual(infer(source("expect(await readItem()).toEqual({city:'Kyoto',name});")), {
    helper: 'readItem',
    args: [],
    fields: ['name', 'city'],
  });
});

test('maps boolean and numeric projections in input order', () => {
  const text = source(
    "expect(await readItem(page.request)).toMatchObject({active:false,limit:12,name,city:'Kyoto'});",
  ).replace(
    'await page.click',
    "await page.uncheck('#active'); await page.fill('#limit','12'); await page.click",
  );
  assert.deepEqual(infer(text), {
    helper: 'readItem',
    args: ['page.request'],
    fields: ['name', 'city', 'active', 'limit'],
  });
  assert.equal(infer(text.replace("'12'", "'012'")), undefined);
});

test('does not join reads, guess IDs or accept ambiguous or transformed results', () => {
  for (const tail of [
    assertion.replace('user.id)', 'name)'),
    assertion.replace('getUser', 'getOrAddUser'),
    assertion.replace('getUser', 'loadOrInitProfile'),
    assertion.replace('getUser', 'fetchAndConsume'),
    assertion.replace('getUser', 'getOrCreateUser'),
    assertion.replace('getUser', 'findOneAndUpdate'),
    assertion.replace('getUser', 'getOrInsert'),
    assertion.replace('getUser', 'fetchAndReset'),
    assertion.replace('getUser', 'getClient.update'),
    assertion.replace('id:user.id', 'owner:{id:user.id}'),
    assertion.replace('api.getUser', 'saveItem'),
    assertion.replace('api.getUser', 'unknown'),
    assertion.replace('request, user.id', "'literal'"),
    assertion.replace('request, user.id', 'getArgs()'),
    assertion.replace('request, user.id', 'late'),
    assertion.replace('request, user.id', 'user.secret'),
    assertion.replace('title:name', 'password:name'),
    assertion.replace('title:name', 'title:name.toUpperCase()'),
    assertion.replace('title:name', 'title:name,display:name'),
    assertion.replace('title:name', 'title:name,title:name'),
    assertion.replace('title:name', '...other,title:name'),
    assertion.replace('id:user.id', 'id:123'),
    assertion.replace('id:user.id', 'id:getId()'),
    assertion.replace('id:user.id', 'id:unknown.id'),
    assertion.replace('city:', "'a.b':"),
    assertion.replace('toMatchObject', 'not.toMatchObject'),
    assertion.replace('toMatchObject', 'toBe'),
    assertion.replace('toMatchObject', 'toContainEqual'),
    "expect((await readItem()).name).toBe(name); expect((await readItem()).city).toBe('Kyoto');",
    "const saved = await readItem(); await saveItem(page); expect(saved).toEqual({name,city:'Kyoto'});",
    'await saveItem(page);' + assertion,
    'if (enabled) ' + assertion,
  ])
    assert.equal(infer(source(tail)), undefined, tail);
  assert.equal(infer(source(assertion).replaceAll('Kyoto', 'local-only')), undefined);
});

test('points to an array assertion without authorizing an array projection or replay', () => {
  const text = source(
    "const saved = (await api.getUser(user.id)).contacts;\nexpect(saved).toHaveLength(1);\nexpect(saved[0]).toMatchObject({name,city:'Kyoto'});",
  );
  assert.deepEqual(titles(text)[0].assertion, {
    line: 9,
    helper: 'api.getUser',
    args: ['user.id'],
    fields: ['contacts[0].name', 'contacts[0].city'],
  });
  assert.equal(infer(text), undefined);
  assert.equal(titles(text.replace('api.getUser', 'saveItem'))[0].assertion, undefined);
  assert.equal(titles(text.replace("await page.click('#save');", ''))[0].assertion, undefined);
});

test('preview never evaluates the spec and opt-in never falls back or picks a different test', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-hint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'item.spec.ts');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'explore', file, '--json', ...args], { encoding: 'utf8' });
  const original = "throw Error('side effect');\n" + source(assertion);
  writeFileSync(file, original);
  for (const flags of [[], ['--infer-read']]) {
    const r = run(...flags);
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.readSource, flags.length ? 'helper' : 'editor');
    assert.deepEqual(data.readTiming, flags.length
      ? { timeoutMs: 2500, confirmAfterMs: 1250, finalConfirmAfterMs: 2000 }
      : undefined);
    assert.deepEqual(data.candidates[0].readHint, expected);
    assert.doesNotMatch(r.stdout + r.stderr, /local-only|side effect|Kyoto/);
  }
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.match(
    run('--infer-read', '--read-helper', 'api.getUser', '--read-fields', 'a,b').stderr,
    /Choose/,
  );
  writeFileSync(file, source('expect(await readItem()).toMatchObject({name});'));
  const r = run('--infer-read', '--run');
  assert.equal(r.status, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.baseline, 'not-run');
  assert.equal(report.status, 'unsupported');
  assert.equal(report.candidates[0].readAssertion.helper, 'readItem');
  assert.equal(report.candidates[0].readAssertion.fields, undefined);
  writeFileSync(
    file,
    original + source('').slice(source('').indexOf("test('edit'")).replace("'edit'", "'second'"),
  );
  assert.match(run('--infer-read', '--run').stderr, /--title/);
});

test('locates transformed reads without projecting them or confusing array methods with reads', () => {
  const cases = [
    [
      "await expect.poll(() => mapping(api)).toEqual({}); await page.click('#other'); expect(await api.getUser()).toBeTruthy();",
      undefined,
    ],
    [
      'const value = await api.getUser(user.id); expect(value.price).toBe(amount * 100);',
      'api.getUser',
    ],
    [
      'await expect\n.poll(async () => {const items=await listUsers(request);return items.find(x=>x.active)?.name;}).toBe(name);',
      'listUsers',
    ],
    [
      'const {item} = await client.gql("query GetItem { item { name } }"); expect(item.name).toBe(name);',
      'client.gql',
    ],
    [
      "const value = await api.getUser(user.id); expect(value.data).toBeDefined(); const after = await api.getUser(user.id); expect(after.city).toBe('Kyoto');",
      'api.getUser',
    ],
    ['expect(ops.find(x=>x.value)).toBe(name);', undefined],
    ['expect(await page.getByLabel("Name").getAttribute("value")).toBe(name);', undefined],
    ['expect(await client.gql("mutation Update { item { name } }")).toEqual({name});', undefined],
    ['expect(await page.waitForResponse(url)).toBeTruthy();', undefined],
    ['expect(await saveItem(page)).toMatchObject({name});', undefined],
    ['expect(await api.getSecret()).toEqual({name});', undefined],
  ];
  for (const [tail, helper] of cases) {
    const text = source(tail);
    const assertion = titles(text)[0].assertion;
    assert.equal(assertion?.helper, helper, tail);
    assert.equal(assertion?.fields, undefined);
    assert.equal(infer(text), undefined);
  }
});

test('keeps a literal status wait separate from the stored fields', () => {
  const status = "await expect(page.getByRole('status')).toHaveText('Saved');";
  assert.deepEqual(infer(source(status + assertion)), expected);
  assert.equal(
    infer(source(status.replace("'Saved'", 'await saveItem(page)') + assertion)),
    undefined,
  );
  assert.deepEqual(infer(source(assertion.replace('getUser', 'getById'))), {
    ...expected,
    helper: 'api.getById',
  });
  assert.equal(
    titles(source("await expect(details.getKeyText('item')).toBeVisible();"))[0].assertion,
    undefined,
  );
});

test('requires locator evidence for boolean and numeric response fields', () => {
  const text = source(
    "expect(await readItem()).toMatchObject({success:true, version:1, name,city:'Kyoto'});",
  );
  for (const action of ["await page.check('#active');", "await page.fill('#count','1');"]) {
    const ambiguous = text.replace('await page.click', action + 'await page.click');
    assert.equal(infer(ambiguous), undefined);
    assert.equal(titles(ambiguous)[0].assertion.fields, undefined);
  }
});

test('infers a selected edit and a single edit step without importing outer assertions', () => {
  const text = source(assertion).replace(
    "await page.fill('#name'",
    "await page.fill('#other','initial');\nawait page.fill('#name'",
  );
  let hint;
  generate(text, { explore: true, editLine: 7 }, undefined, undefined, (_, reader) => {
    hint = reader;
  });
  assert.deepEqual(hint, expected);
  const step = source('await ' + assertion + '\n});').replace(
    "await page.fill('#name'",
    "await test.step('edit item',async()=>{\nawait page.fill('#name'",
  );
  assert.deepEqual(infer(step), expected);
  assert.equal(infer(step.replace('await ' + assertion + '\n});', '});\n' + assertion)), undefined);
});

test('prints inference warnings only when the suggested read is selected', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-print-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'item.spec.ts');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...flags) =>
    spawnSync(process.execPath, [cli, 'explore', file, ...flags], { encoding: 'utf8' });
  writeFileSync(file, source(assertion.replace('id:user.id,', '')));
  assert.match(run().stdout, /review before using --infer-read/);
  assert.doesNotMatch(run().stdout, /same record/);
  assert.match(run('--infer-read').stdout, /inferred reader: api\.getUser.*\n.*same record/);
  writeFileSync(
    file,
    source("expect(await readItem()).toMatchObject({success:true,name,city:'Kyoto'});").replace(
      'await page.click',
      "await page.check('#active');await page.click",
    ),
  );
  const r = run('--infer-read', '--run', '--json');
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).baseline, 'not-run');
});

test('does not treat Playwright method names or empty values as locator evidence', () => {
  for (const [input, extra] of [
    ["await page.fill('#count','1');", 'page:1'],
    ["await page.fill('#note','');", "error:''"],
  ]) {
    const text = source(
      "expect(await readItem()).toMatchObject({name,city:'Kyoto'," + extra + '});',
    ).replace('await page.click', input + 'await page.click');
    assert.equal(infer(text), undefined);
  }
});

test('generate previews a reader without executing it and requires a complete mapping on opt-in', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-generate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'edit.spec.ts');
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...flags) =>
    spawnSync(process.execPath, [cli, 'generate', file, ...flags], { encoding: 'utf8' });
  const original = "throw Error('side effect');\n" + source(assertion);
  writeFileSync(file, original);
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /Editor checks only.*explore.*--infer-read/);
  assert.doesNotMatch(preview.stderr + preview.stdout, /Kyoto|local-only|side effect/);
  assert.doesNotMatch(generate(original, {}), /storedPairReader/);
  assert.match(run('--read-helper', 'api.getUser').stderr, /--read-fields/);
  assert.match(run('--infer-read', '--read-helper', 'api.getUser', '--read-fields', 'a,b').stderr, /Choose/);
  writeFileSync(file, source('expect(await readItem()).toMatchObject({name});'));
  const bad = run('--infer-read', '--write');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /No reusable read assertion/);
  writeFileSync(file, original);
  assert.match(run('--confirm-after-ms', '800').stderr, /requires --infer-read or --read-helper/);
  for (const invalid of ['0', '0.5', '2147483648', '1e3', '100ms']) {
    const rejected = run('--infer-read', '--confirm-after-ms', invalid, '--write');
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /--confirm-after-ms must be an integer/);
  }
  assert.match(run('--infer-read', '--read-timeout-ms', '0').stderr, /--read-timeout-ms must/);
  assert.match(run('--final-confirm-after-ms', '500').stderr, /requires --infer-read or --read-helper/);
  assert.match(run('--infer-read', '--final-confirm-after-ms', '0').stderr, /--final-confirm-after-ms must/);
  const manual = run('--read-helper', 'api.getUser', '--read-fields', 'a,b',
    '--read-timeout-ms', '4000', '--final-confirm-after-ms', '3000');
  assert.equal(manual.status, 0, manual.stderr);
  assert.match(manual.stderr, /4000 ms per save.*1250 ms.*1250 and 3000 ms/);
  const written = run('--infer-read', '--confirm-after-ms', '800', '--write');
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(file, 'utf8'), original);
  const spec = readFileSync(join(dir, 'edit.stateprint.spec.ts'), 'utf8');
  assert.doesNotMatch(spec, /finalConfirmAfterMs/);
  assert.match(spec, /timeoutMs: 2500,\s+confirmAfterMs: 800,/);
  assert.match(spec, /spReader\(\(\) => api.getUser\(request, user.id\)/);
  assert.match(spec, /fields: \["data.title","data.city"\]/);
  assert.match(spec, /id: \{ path: "data.id", value: user.id \}/);
  assert.doesNotMatch(spec, /STATEPRINT_RESULT|toMatchObject/);
});

test('accepts literal visibility checks around an API assertion without skipping arbitrary calls', () => {
  const saved = "await expect(page.getByText('Saved')).toBeVisible();";
  assert.deepEqual(infer(source(saved + assertion)), expected);
  assert.deepEqual(infer(source(assertion + saved)), expected);
  for (const other of [
    saved.replace("'Saved'", 'saveItem()'),
    saved.replace('page.getByText', 'api.getByText'),
    saved.replace('toBeVisible()', 'toBeVisible(saveItem())'),
    saved.replace('await ', ''),
    saved.replace('toBeVisible', 'click'),
  ]) assert.equal(infer(source(other + assertion)), undefined);
});
