import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { storedPairReader } from '../dist/index.js';
import { generate } from '../dist/generate.js';
import { readOptions } from '../dist/read-helper.js';

const mapping = {
  fields: ['item.capacity', 'item.active'],
  checkboxes: [false, true],
  id: { path: 'item.id', value: 0 },
};

test('reads each snapshot anew, preserves false and normalizes numeric inputs', async () => {
  let count = 0;
  const read = storedPairReader(
    () => ({
      ok: () => true,
      json: async () => ({ item: { id: 0, capacity: count++, active: false } }),
    }),
    mapping,
  );
  assert.deepEqual(await read(), { field1: '0', field2: false });
  assert.deepEqual(await read(), { field1: '1', field2: false });
});

test('never treats a failed read, malformed field or different ID as a saved value', async () => {
  const valid = { id: 0, capacity: 0, active: true };
  const read = (item) => storedPairReader(() => ({ item }), mapping)();
  for (const item of [
    null,
    Object.create(valid),
    { ...valid, capacity: NaN },
    { ...valid, active: 1 },
    { ...valid, capacity: null },
    { ...valid, active: 'false' },
    { ...valid, capacity: {} },
  ])
    await assert.rejects(read(item), /READ_FIELD_MISMATCH/);
  for (const id of [undefined, null, ' ', false, {}, NaN])
    assert.throws(
      () => storedPairReader(() => {}, { ...mapping, id: { path: 'item.id', value: id } }),
      /READ_ID_MISMATCH/,
    );
  await assert.rejects(read({ ...valid, id: '0' }), /READ_ID_MISMATCH/);
  let row = valid;
  const stable = storedPairReader(() => ({ item: row }), mapping);
  await stable();
  row = { ...valid, id: 42 };
  await assert.rejects(stable(), /READ_ID_MISMATCH/);
  for (const load of [
    () => {
      throw new Error('private');
    },
    async () => ({ ok: () => false, json: () => ({ item: valid }) }),
    () => ({
      ok: () => true,
      json: async () => {
        throw new Error('private');
      },
    }),
  ])
    await assert.rejects(storedPairReader(load, mapping), { message: 'READ_FAILED' });
});

const source = `import { test, expect } from 'playwright/test';
import * as api from './records';
test('edit', async ({page, request: client, ctx}) => {
  const { record } = ctx;
  await page.goto('/edit');
  await page.locator('#name').fill('Sam');
  await page.locator('#active').check();
  await page.locator('#city').fill('Oslo');
  await page.locator('#save').click();
  const late = await api.get(client, record.id);
});`;
const options = {
  explore: true,
  reader: readOptions('api.get', 'profile.name,active,city', 'client,record.id', 'id=record.id'),
};

test('keeps the same reader and pair projection in a probe and a saved regression', () => {
  for (const record of [true, false]) {
    const result = generate(source, options, undefined, {
      indices: [1, 2],
      cases: [{ first: 1, stale: true }],
      record,
    });
    assert.match(result, /api.get\(client, record.id\)/);
    assert.match(result, /fields: \["active","city"\]/);
    assert.match(result, /checkboxes: \[true,false\]/);
    assert.match(result, /path: "id", value: record.id/);
    assert.doesNotMatch(result, /profile.name|#name|const late/);
  }
});

test('rejects expressions, missing bindings, type-only imports and incomplete projections', () => {
  for (const bad of [
    ['get'],
    [undefined, 'name,city'],
    ['get', 'name,name'],
    ['get', 'a,b', 'ctx()'],
    ['get()', 'a,b'],
    ['get', 'a,b', 'page', 'id=1'],
    ['get', 'a,b', 'page', 'id=a=b'],
    ['get', 'a,b', 'ctx.__proto__'],
    ['get', 'a,b', 'page);save(page'],
  ])
    assert.throws(() => readOptions(...bad));
  assert.throws(() => generate(source.replace('import *', 'import type *'), options));
  for (const args of ['late', 'request', 'unknown.id'])
    assert.throws(
      () => generate(source, { explore: true, reader: readOptions('api.get', 'a,b,c', args) }),
      /scope/,
    );
  assert.throws(
    () => generate(source, { explore: true, reader: readOptions('api.get', 'a,b') }),
    /per input/,
  );
});

test('preview reports the source without calling the helper or disclosing field names', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stateprint-reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'record.spec.ts');
  writeFileSync(file, "throw new Error('unexpected execution');\n" + source);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const args = ['--read-helper', 'api.get', '--read-fields', 'privateA,b,c', '--read-args', 'none'];
  const run = (...flags) => spawnSync(process.execPath, [cli, ...flags], { encoding: 'utf8' });
  const result = run('explore', file, '--json', ...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).readSource, 'helper');
  assert.doesNotMatch(result.stdout, /privateA|unexpected execution/);
  const warned = run('explore', file, '--run', ...args);
  assert.match(warned.stderr, /same record/);
  const preview = run('generate', file, ...args);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /Storage checks/);
  assert.doesNotMatch(preview.stdout + preview.stderr, /privateA|unexpected execution/);
  assert.equal(run('explore', file, '--read-id', 'id=ctx.id').status, 1);
});
