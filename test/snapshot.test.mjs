import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint } from 'stateprint';

const empty = { ids: [], total: 0 };
const two = { ids: ['a', 'b'], total: 2 };
const pageOne = { ids: ['a'], total: 2 };

test('a partial baseline proves neither absence nor the scope of a deletion', async () => {
  for (const expect of [{ created: ['b'] }, { removed: ['a'], retained: '*' }]) {
    await assert.rejects(
      stateprint.verify({
        readAll: () => pageOne,
        expect,
        action: () => assert.fail('a truncated baseline must not trigger a write'),
      }),
      { name: 'TypeError', message: /Count mismatch in readAll\(\) before the action.*total 2, received 1/ },
    );
  }
});

test('totals must describe unique IDs even when the response is empty', async () => {
  for (const snapshot of [
    ...[undefined, null, false, '0', -1, 0.5, NaN, Infinity, 2 ** 53].map((total) => ({ ids: [], total })),
    { ids: [], total: 1 },
    { ids: ['a'], total: 0 },
    { ids: ['a', 'a'], total: 2 },
    { ids: ['a', 'a'], total: 1 },
    { ids: {}, total: 0 },
    { total: 0 },
  ]) {
    await assert.rejects(
      stateprint.verify({
        readAll: () => snapshot,
        expect: { created: ['b'] },
        action: () => assert.fail('invalid snapshot'),
      }),
      TypeError,
    );
  }
});

test('a total smaller than the returned list also fails without logging IDs', async () => {
  await assert.rejects(
    stateprint.verify({
      readAll: () => ({ ids: ['first', 'second'], total: 1 }),
      action: () => assert.fail('inconsistent count'),
      expect: { created: ['new'] },
    }),
    {
      name: 'TypeError',
      message: 'Count mismatch in readAll() before the action. Server total 1, received 2.',
    },
  );
});

test('a changing total is valid when every read is complete', async () => {
  const rows = [empty, { ids: ['a'], total: 1 }, two];
  let writes = 0;
  const result = await stateprint.verify({
    readAll: async () => rows.shift(),
    action() { writes++; },
    expect: { created: ['a', 'b'] },
    timeoutMs: 1000,
    intervalMs: 1,
  });
  assert.equal(writes, 1);
  assert.deepEqual(result.created, ['a', 'b']);
  assert.equal(result.attempts, 2);

  const remaining = [two, { ids: ['b'], total: 1 }];
  const report = await stateprint.verify({
    readAll: () => remaining.shift(),
    action() {},
    expect: { removed: ['a'], retained: '*' },
  });
  assert.deepEqual(report.unexpectedlyRemoved, []);
});

test('an incomplete result cannot establish deletion, even on confirmation', async () => {
  for (const confirmAfterMs of [0, 1]) {
    const rows = [two, ...(confirmAfterMs ? [empty] : []), { ids: [], total: 1 }, empty];
    let writes = 0;
    await assert.rejects(
      stateprint.verify({
        readAll: () => rows.shift(),
        action() { writes++; },
        expect: { removed: ['a', 'b'] },
        timeoutMs: 1000,
        confirmAfterMs,
      }),
      { name: 'TypeError', message: /Count mismatch in readAll\(\) after the action/ },
    );
    assert.equal(writes, 1);
    assert.deepEqual(rows, [empty]);
  }
});

test('switching formats cannot silently disable the total check', async () => {
  for (const rows of [[two, []], [two.ids, empty]]) {
    await assert.rejects(
      stateprint.verify({
        readAll: () => rows.shift(),
        action() {},
        expect: { removed: ['a', 'b'] },
      }),
      /same format/,
    );
  }
});
