import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { observeForm } from '../dist/dom.js';
import { domPlan } from '../dist/dom-plan.js';
import { generate, syntax } from '../dist/generate.js';

test('requires both distinct changes on one successful request during submit', async () => {
  async function check(data, opts = {}) {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'https://example.test/edit',
      mainFrame: () => page,
    });
    const form = observeForm(page);
    function field() {
      let value = 'old';
      return {
        page: () => page,
        evaluate: async () => !opts.block,
        inputValue: async () => value,
        fill: async (v) => {
          value = v;
        },
      };
    }
    const first = field();
    await form.fill(first, 'A');
    await form.fill(field(), opts.second ?? 'B');
    if (opts.reset) await first.fill('old');
    const send = () =>
      page.emit('request', {
        frame: () => page,
        method: () => 'POST',
        url: () => opts.url ?? page.url(),
        redirectedFrom: () => null,
        headers: () => ({ 'content-type': opts.mime ?? 'application/json' }),
        postData: () => data,
        response: async () => ({ ok: () => !opts.reject, fromServiceWorker: () => false }),
      });
    send();
    let calls = 0;
    const result = await form.save(async () => {
      calls++;
      if (!opts.skip) send();
      if (opts.twice) send();
    });
    assert.equal(calls, 1);
    assert.equal(page.listenerCount('request'), 0);
    return result;
  }
  assert.equal(await check('a=A&a=B', { mime: 'application/x-www-form-urlencoded' }), 'unverified');
  const valid = '{"a":"A","b":"B"}';
  assert.equal(await check(valid), 'POST');
  assert.equal(await check('a=A&b=B', { mime: 'application/x-www-form-urlencoded' }), 'POST');
  for (const data of [
    '{}',
    'bad',
    '{"a":"A","token":"B"}',
    '{"a":"A","b":"B","c":"B"}',
    '{"a":"A","b":{"c":"B"}}',
  ])
    assert.equal(await check(data), 'unverified');
  for (const opts of [
    { skip: true },
    { twice: true },
    { block: true },
    { reject: true },
    { reset: true },
    { second: 'A' },
    { second: 'old' },
    { url: 'https://other.test/' },
  ])
    assert.equal(await check(valid, opts), 'unverified');
});

test('isolates selected inputs without dropping arbitrary actions', () => {
  const plan = (middle, pair) => {
    const { ts, file } = syntax(`test('edit',async({page})=>{
 await page.getByLabel('Name').fill('A');
 await page.getByLabel('City').fill('B');
 ${middle}
 await saveChanges(page);
 });`);
    return domPlan(ts, file, 1, pair);
  };
  const extra = "await page.getByLabel('State').fill('C');";
  assert.equal(plan(extra), undefined);
  const p = plan(extra, '2,3');
  assert.match(p.observed, /State/);
  assert.doesNotMatch(p.reduced, /State/);
  assert.deepEqual(p.trace.fields, [2, 3]);
  for (const action of [
    "await page.getByLabel('Save').click();",
    "await page.getByLabel('State').fill(change());",
    'await other();',
  ])
    assert.equal(plan(action, '2,3'), undefined);
});

test('only ignores routing helpers outside the selected test and hooks', () => {
  const source = `import {test,expect} from 'playwright/test';
 async function mock(page){await page.route('/icons',route=>route.abort());}
 test('other',async({page})=>{await mock(page);});
 test('edit',async({page})=>{
 await page.goto('/');
 await page.getByLabel('Name').fill('Ada');
 await page.getByLabel('City').fill('York');
 await page.getByRole('button',{name:'Save'}).click();
 await expect(page.getByRole('status')).toHaveText('Saved');
 });`;
  const opts = { title: 'edit', dom: true, explore: true, runtime: true };
  assert.doesNotThrow(() => generate(source, opts));
  assert.throws(
    () => generate(source + '\ntest.beforeEach(async({page})=>{await mock(page)});', opts),
    /page-specific/,
  );
  assert.throws(
    () => generate(source.replace('await page.goto', 'await mock(page); await page.goto'), opts),
    /page-specific/,
  );
});
