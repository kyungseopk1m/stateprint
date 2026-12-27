import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { stateprint, StateprintError } from 'stateprint';

test('an older form saves the title and silently drops a tag', async () => {
  for (const unchanged of ['*', ['tags']]) {
    const row = { title: 'Old', tags: ['first', 'private-tag'] };
    await assert.rejects(
      stateprint.verify({
        compare: 'json',
        read: () => row,
        action() {
          row.title = 'New';
          row.tags.pop();
        },
        expect: { saved: { title: 'New' }, unchanged },
      }),
      (error) => {
        assert.ok(error instanceof StateprintError);
        assert.equal(error.code, 'UNEXPECTED_CHANGE');
        assert.deepEqual(error.report.changed, ['tags']);
        assert.deepEqual(error.report.matched, ['title']);
        assert.doesNotMatch(error.stack + JSON.stringify(error), /private-tag|first|Old|New/);
        return true;
      },
    );
  }
});

test('a reordered object with the same nested data still matches', async () => {
  let row = { settings: { view: 'list', tags: [] }, flags: [false, null] };
  const result = await stateprint.verify({
    compare: 'json',
    read: () => structuredClone(row),
    action() {
      row = { flags: [false, null], settings: { tags: [{ id: 1, name: 'a' }], view: 'grid' } };
    },
    expect: {
      saved: { settings: { view: 'grid', tags: [{ name: 'a', id: 1 }] } },
      unchanged: '*',
    },
  });
  assert.deepEqual(result.matched, ['settings']);
  assert.deepEqual(result.changed, []);
});

test('array order, types, duplicate values and object keys matter', async () => {
  for (const [left, right] of [
    [['a', 'b'], ['b', 'a']],
    [[1], ['1']],
    [[true], [true, true]],
    [[null], []],
    [{}, []],
    ['[]', []],
    [1, '1'],
    [{ ['__proto__']: true }, {}],
    [{ id: 1 }, { code: 1 }],
    [{ 'a:b': 'c' }, { a: 'b:c' }],
  ]) {
    const row = { value: left, n: 0 };
    await assert.rejects(
      stateprint.verify({
        compare: 'json',
        read: () => row,
        action() { row.value = right; row.n++; },
        expect: { saved: { n: 1 }, unchanged: '*' },
      }),
      (error) => {
        assert.equal(error.code, 'UNEXPECTED_CHANGE');
        assert.deepEqual(error.report.changed, ['value']);
        return true;
      },
    );
  }
});

test('a reader in another VM can return plain objects and arrays', async () => {
  let saved = false;
  const result = await stateprint.verify({
    compare: 'json',
    read: () => ({ data: runInNewContext('({ tags: saved ? ["x"] : [] })', { saved }) }),
    action() { saved = true; },
    expect: { saved: { data: { tags: ['x'] } } },
  });
  assert.deepEqual(result.matched, ['data']);
});

test('the same object can appear twice without creating a cycle', async () => {
  const tag = { id: 3 };
  const row = { title: 'Old', tags: [tag, tag] };
  const report = await stateprint.verify({
    compare: 'json',
    read: () => row,
    action() {
      row.title = 'New';
      row.tags = [{ id: 3 }, { id: 3 }];
    },
    expect: { saved: { title: 'New' }, unchanged: '*' },
  });
  assert.deepEqual(report.changed, []);
});

test('nested expectations are copied before the first read', async () => {
  const desired = ['expected'];
  let row = { n: 0, tags: [] };
  await assert.rejects(
    stateprint.verify({
      compare: 'json',
      read() { desired[0] = 'actual'; return row; },
      action() { row = { n: 1, tags: desired }; },
      expect: { saved: { n: 1, tags: desired } },
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_SAVE');
      assert.deepEqual(error.report.matched, ['n']);
      assert.deepEqual(error.report.mismatched, ['tags']);
      return true;
    },
  );
});

test('a structurally equal value skips the action', async () => {
  await assert.rejects(
    stateprint.verify({
      compare: 'json',
      read: () => ({ tags: [{ title: 'a', id: 3 }] }),
      action: () => assert.fail('already matched'),
      expect: { saved: { tags: [{ id: 3, title: 'a' }] } },
    }),
    (error) => {
      assert.equal(error.code, 'ALREADY_MATCHED');
      assert.equal(error.report.attempts, 0);
      assert.deepEqual(error.report.alreadyMatched, ['tags']);
      return true;
    },
  );
});

test('JSON comparison rejects values a serializer could silently change or skip', async () => {
  const cycle = {};
  cycle.parent = cycle;
  const getSecret = () => assert.fail('must not invoke getters or toJSON');
  const values = [
    [undefined], [NaN], { secret: Infinity }, [1n], [Symbol('secret')], [getSecret],
    new Array(1), new Date(), new Map(), new Set(), new Uint8Array([1]),
    new (class Tag { id = 1; })(), new (class Tags extends Array {})(),
    runInNewContext('new Date()'), runInNewContext('new (class Custom {})()'),
    Object.assign([], { secret: true }), { [Symbol()]: 1 }, { toJSON: getSecret },
    Object.defineProperty({}, 'secret', { get: getSecret, enumerable: true }),
    Object.defineProperty({}, 'secret', { value: 1 }), cycle,
  ];
  for (const value of values) {
    for (const invalid of ['before', 'after', 'expected']) {
      let writes = 0;
      const saved = { field: invalid === 'expected' ? value : [1] };
      await assert.rejects(
        stateprint.verify({
          compare: 'json',
          read: () => ({ field: invalid === (writes ? 'after' : 'before') ? value : [] }),
          action() { writes++; },
          expect: { saved },
        }),
        (error) => {
          assert.ok(error instanceof TypeError);
          assert.match(error.message, /field "field".*JSON/);
          assert.doesNotMatch(error.message, /secret|parent/);
          return true;
        },
      );
      assert.equal(writes, invalid === 'after' ? 1 : 0);
    }
  }
});

test('the default scalar check still rejects arrays, and invalid modes skip the write', async () => {
  for (const check of [
    { read: () => ({ n: [] }), expect: { saved: { n: 'test' } } },
    { compare: 'jsn', read: () => ({ n: 0 }), expect: { saved: { n: 1 } } },
    { compare: 'json', readAll: () => [], expect: { unchanged: '*' } },
  ]) {
    await assert.rejects(
      stateprint.verify({ ...check, action: () => assert.fail('must not run') }),
      TypeError,
    );
  }
});

test('JSON validation continues beyond the compile-time recursion limit', async () => {
  function nested(value) {
    for (let i = 0; i < 20; i++) value = { next: value };
    return value;
  }
  let writes = 0;
  const check = {
    compare: 'json',
    action() { writes++; },
    expect: { saved: { title: 'New' }, unchanged: '*' },
  };
  await assert.rejects(stateprint.verify({
    ...check,
    read: () => ({ title: 'Old', data: nested(new Date()) }),
  }), { name: 'TypeError', message: /field "data" must be a JSON value/ });
  assert.equal(writes, 0);
  const report = await stateprint.verify({
    ...check,
    read: () => ({ title: writes ? 'New' : 'Old', data: nested('today') }),
  });
  assert.equal(writes, 1);
  assert.deepEqual(report.changed, []);
});

test('a confirmation read checks protected JSON fields again', async () => {
  const snapshots = [
    { n: 0, tags: [] },
    { n: 1, tags: [] },
    { n: 1, tags: ['extra'] },
  ];
  let writes = 0;
  await assert.rejects(
    stateprint.verify({
      compare: 'json',
      read: () => snapshots.shift(),
      action() { writes++; },
      expect: { saved: { n: 1 }, unchanged: '*' },
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.equal(error.report.firstMatchAttempt, 1);
      assert.deepEqual(error.report.changed, ['tags']);
      return true;
    },
  );
  assert.equal(writes, 1);
});
