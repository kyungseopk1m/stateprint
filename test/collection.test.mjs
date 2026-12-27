import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint, StateprintError } from 'stateprint';

const unexpected = () => assert.fail('Nothing should run');

test('ambiguous or invalid collections fail before a read or write', async () => {
  const check = { readAll: unexpected, action: unexpected };
  for (const ids of [[], [' '], [1, 1], [false], [1.5], [NaN], null, 2]) {
    await assert.rejects(stateprint.verify({ ...check, expect: { created: ids } }), TypeError);
    await assert.rejects(
      stateprint.verify({ ...check, expect: { removed: [0], retained: ids } }),
      TypeError,
    );
  }
  for (const expect of [
    { created: [1], removed: [2] },
    { created: [1], retained: [2] },
    { created: [1], saved: { id: 1 } },
    { removed: [1], retained: [1] },
    { removed: [1], retained: undefined },
    { removed: [1], retianed: [2] },
    { retained: [1] },
  ]) {
    await assert.rejects(stateprint.verify({ ...check, expect }), TypeError);
  }
  await assert.rejects(
    stateprint.verify({ lookup: unexpected, action: unexpected, expect: { removed: [1], retained: '*' } }),
    /requires readAll/,
  );
});

test('a pre-existing ID prevents the entire creation without claiming a new record', async () => {
  await assert.rejects(
    stateprint.verify({
      readAll: () => ['a', 'unrelated'],
      expect: { created: ['b', 'a'] },
      action: unexpected,
    }),
    (error) => {
      assert.ok(error instanceof StateprintError);
      assert.equal(error.code, 'ALREADY_PRESENT');
      assert.equal(error.report.attempts, 0);
      assert.deepEqual(error.report.created, []);
      assert.deepEqual(error.report.alreadyPresent, ['a']);
      assert.deepEqual(error.report.missing, ['b']);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /unrelated/);
      return true;
    },
  );
});

test('neither a missing baseline nor an incomplete response establishes creation', async () => {
  for (const before of [true, false]) {
    let writes = 0;
    await assert.rejects(
      stateprint.verify({
        lookup: () => before || writes ? [] : [{ id: 0, present: false }],
        expect: { created: [0] },
        action() { writes++; },
        timeoutMs: 1000,
      }),
      /Incomplete lookup/,
    );
    assert.equal(writes, before ? 0 : 1);
  }
});

test('creation requires all keys in the same read, in any response order', async () => {
  const states = [[], [0], ['0'], ['0', 0]];
  const targets = [0, '0'];
  let writes = 0;
  const report = await stateprint.verify({
    lookup(ids) {
      assert.ok(Object.isFrozen(ids));
      assert.deepEqual(ids, [0, '0']);
      const present = states.shift();
      return ids.toReversed().map((id) => ({ id, present: present.includes(id) }));
    },
    expect: { created: targets },
    action() { writes++; targets.length = 0; },
    intervalMs: 1,
    timeoutMs: 1000,
  });
  assert.equal(writes, 1);
  assert.deepEqual(report, {
    name: 'Create records', attempts: 3, created: [0, '0'], missing: [], alreadyPresent: [],
  });
});

test('numeric and string IDs remain distinct even when one is already present', async () => {
  const rows = [1];
  const report = await stateprint.verify({
    readAll: () => rows,
    action() { rows.push('1'); },
    expect: { created: ['1'] },
  });
  assert.deepEqual(report.created, ['1']);
});

test('a creation rolled back before confirmation uses the final snapshot', async () => {
  const rows = [[], [1, 2], [2], [1, 2]];
  await assert.rejects(
    stateprint.verify({
      readAll: () => rows.shift(),
      expect: { created: [1, 2] },
      action() {},
      timeoutMs: 1000,
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_CREATION');
      assert.equal(error.report.firstMatchAttempt, 1);
      assert.equal(error.report.attempts, 2);
      assert.deepEqual(error.report.created, [2]);
      assert.deepEqual(error.report.missing, [1]);
      assert.match(error.message, /Still missing: \[1\]/);
      return true;
    },
  );
  assert.deepEqual(rows, [[1, 2]]);
});

test('an absent protected ID prevents a deletion', async () => {
  await assert.rejects(
    stateprint.verify({
      lookup: (ids) => ids.map((id) => ({ id, present: id === 'a' })),
      expect: { removed: ['a'], retained: ['b'] },
      action: unexpected,
    }),
    { code: 'MISSING_BEFORE', missingBefore: ['b'] },
  );
});

test('a partial deletion can also remove a protected ID', async () => {
  const states = [['a', 'b', 'c', 'other'], ['a']];
  const retained = ['c'];
  await assert.rejects(
    stateprint.verify({
      readAll: () => states.shift(),
      expect: { removed: ['a', 'b'], retained },
      action() { retained.length = 0; },
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_REMOVAL');
      assert.deepEqual(error.report.remaining, ['a']);
      assert.deepEqual(error.report.removed, ['b']);
      assert.deepEqual(error.report.unexpectedlyRemoved, ['c']);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /other/);
      return true;
    },
  );
});

test('the wildcard guards the original IDs across retries and confirmation', async () => {
  const rows = [0, '0'];
  const after = [[], ['0', 'new'], []];
  let writes = 0;
  await assert.rejects(
    stateprint.verify({
      readAll() {
        if (writes) rows.splice(0, rows.length, ...after.shift());
        return rows;
      },
      expect: { removed: [0], retained: '*' },
      action() { writes++; },
      timeoutMs: 1000,
      intervalMs: 1,
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_REMOVAL');
      assert.equal(error.report.firstMatchAttempt, 2);
      assert.deepEqual(error.report.unexpectedlyRemoved, ['0']);
      return true;
    },
  );
  assert.equal(writes, 1);
});
