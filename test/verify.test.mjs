import assert from 'node:assert/strict';
import test from 'node:test';
import { StateprintError, stateprint } from 'stateprint';

const selected = { removed: ['a', 'b'] };

test('takes a snapshot before the action and reports only selected IDs', async () => {
  const calls = [];
  const ids = ['a', 'c', 'b'];
  const report = await stateprint.verify({
    name: 'Clear queue',
    async read() {
      calls.push('read');
      return ids;
    },
    async action() {
      calls.push('write');
      ids.splice(0, 3, 'c', 'd');
    },
    expect: { removed: ['b', 'a'] },
  });
  assert.deepEqual(calls, ['read', 'write', 'read']);
  assert.deepEqual(report, {
    name: 'Clear queue',
    removed: ['b', 'a'],
    remaining: [],
    attempts: 1,
  });
});

test('never clicks if any target was already absent', async () => {
  let actions = 0;
  await assert.rejects(
    stateprint.verify({
      read: () => ['a'],
      action: () => {
        actions++;
      },
      expect: selected,
    }),
    (error) => {
      assert.ok(error instanceof StateprintError);
      assert.equal(error.code, 'MISSING_BEFORE');
      assert.deepEqual(error.missingBefore, ['b']);
      assert.deepEqual(error.report.remaining, ['a']);
      assert.deepEqual(error.report.removed, []);
      assert.equal(error.report.attempts, 0);
      return true;
    },
  );
  assert.equal(actions, 0);
});

test('a successful action with no change fails without retrying by default', async () => {
  let reads = 0;
  await assert.rejects(
    stateprint.verify({
      read: () => {
        reads++;
        return ['a', 'b'];
      },
      action: async () => ({ status: 201 }),
      expect: selected,
    }),
    { code: 'NOT_REMOVED', message: /Expected 2 deletions, observed 0/ },
  );
  assert.equal(reads, 2);
});

test('a partial delete names the survivors without logging unrelated data', async () => {
  const ids = ['a', 'b', 'private-record'];
  await assert.rejects(
    stateprint.verify({
      read: () => ids,
      action: () => {
        ids.shift();
      },
      expect: selected,
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_REMOVAL');
      assert.deepEqual(error.report.remaining, ['b']);
      assert.deepEqual(error.report.removed, ['a']);
      assert.doesNotMatch(error.message, /private-record/);
      return true;
    },
  );
});

test('the selection is independent of a mutable read result', async () => {
  const ids = [0, '0'];
  await assert.rejects(
    stateprint.verify({
      read: () => ids,
      action: () => {
        ids.shift();
      },
      expect: { removed: ids },
    }),
    (error) => {
      assert.deepEqual(error.report.removed, [0]);
      assert.deepEqual(error.report.remaining, ['0']);
      return true;
    },
  );
});

test('polls the read side until all targets disappear in one snapshot', async () => {
  let actions = 0;
  const states = [['a', 'b'], ['a'], ['b'], []];
  const result = await stateprint.verify({
    read: () => states.shift(),
    action: () => {
      actions++;
    },
    expect: selected,
    timeoutMs: 2000,
    intervalMs: 1,
  });
  assert.equal(actions, 1);
  assert.equal(result.attempts, 3);
});

test('the last observation determines the timeout report', async () => {
  let reads = 0;
  await assert.rejects(
    stateprint.verify({
      read: () => (++reads < 3 ? ['a', 'b'] : ['a']),
      action: () => {},
      expect: selected,
      timeoutMs: 40,
      intervalMs: 10,
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_REMOVAL');
      assert.deepEqual(error.report.remaining, ['a']);
      assert.equal(error.report.attempts, reads - 1);
      return true;
    },
  );
});

test('propagates callback errors unchanged at every stage', async () => {
  for (const failAt of [1, 2, 3]) {
    const cause = new Error('callback failed');
    let calls = 0;
    const step = async () => {
      if (++calls === failAt) throw cause;
      return ['a', 'b'];
    };
    await assert.rejects(
      stateprint.verify({
        read: step,
        action: step,
        expect: selected,
        timeoutMs: 500,
      }),
      (error) => error === cause,
    );
    assert.equal(calls, failAt);
  }
});

test('rejects ambiguous inputs before dispatching a write', async () => {
  let actions = 0;
  const check = {
    read: () => ['a', 'b'],
    action: () => {
      actions++;
    },
    expect: selected,
  };
  for (const removed of [[], null, ['a', 'a'], [NaN], [1.1], [null], [' '], [{}], [2 ** 53]]) {
    await assert.rejects(stateprint.verify({ ...check, expect: { removed } }), TypeError);
  }
  for (const opts of [{ action: null }, { read: [] }, { name: '  ' }]) {
    await assert.rejects(stateprint.verify({ ...check, ...opts }), TypeError);
  }
  for (const opts of [
    { timeoutMs: -1 },
    { intervalMs: 0 },
    { timeoutMs: Infinity },
    { timeoutMs: 2 ** 31 },
    { intervalMs: 2 ** 31 },
  ]) {
    await assert.rejects(stateprint.verify({ ...check, ...opts }), RangeError);
  }
  await assert.rejects(stateprint.verify({ ...check, read: () => ['a', 'b', 'b'] }), TypeError);
  assert.equal(actions, 0);
});

test('malformed reads are not evidence that the records disappeared', async () => {
  const values = [['a', 'b'], { error: 'offline' }];
  await assert.rejects(
    stateprint.verify({
      read: () => values.shift(),
      action: () => {},
      expect: selected,
    }),
    /read\(\) after the action/,
  );
});
