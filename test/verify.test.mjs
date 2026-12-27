import assert from 'node:assert/strict';
import test from 'node:test';
import { StateprintError, stateprint } from 'stateprint';

const selected = { removed: ['a', 'b'] };

test('takes a snapshot before the action and reports only selected IDs', async () => {
  const calls = [];
  const ids = ['a', 'c', 'b'];
  const report = await stateprint.verify({
    name: 'Clear queue',
    async readAll() {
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
      readAll: () => ['a'],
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
      readAll: () => {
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
      readAll: () => ids,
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
      readAll: () => ids,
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
    readAll: () => states.shift(),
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

function retryClock(t, lag = 0) {
  const clock = { now: 0, delays: [] };
  t.mock.method(performance, 'now', () => clock.now);
  t.mock.method(globalThis, 'setTimeout', (resume, delay) => {
    clock.delays.push(delay);
    clock.now += delay + lag;
    queueMicrotask(resume);
  });
  return clock;
}

test('a retry needs room for the full interval before the deadline', async (t) => {
  const clock = retryClock(t);
  let reads = 0;
  await assert.rejects(
    stateprint.verify({
      readAll: () => (++reads < 5 ? ['a', 'b'] : ['a']),
      action() { clock.now += 50; },
      expect: selected,
      timeoutMs: 40,
      intervalMs: 10,
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_REMOVAL');
      assert.deepEqual(error.report.remaining, ['a']);
      assert.equal(error.report.attempts, 4);
      return true;
    },
  );
  assert.equal(reads, 5);
  assert.deepEqual(clock.delays, [10, 10, 10]);
});

test('a short timeout does not shorten the default interval', async (t) => {
  const clock = retryClock(t);
  let reads = 0;
  await assert.rejects(stateprint.verify({
    readAll: () => (++reads <= 2 ? ['a', 'b'] : []),
    action() {},
    expect: selected,
    timeoutMs: 70,
  }), { code: 'NOT_REMOVED' });
  assert.equal(reads, 2);
  assert.deepEqual(clock.delays, []);
});

test('a slow first read uses up time available for retries', async (t) => {
  const clock = retryClock(t);
  let reads = 0;
  await assert.rejects(stateprint.verify({
    readAll() {
      if (++reads === 2) clock.now += 50;
      return ['a', 'b'];
    },
    action() {},
    expect: selected,
    timeoutMs: 70,
    intervalMs: 20,
  }), { code: 'NOT_REMOVED' });
  assert.equal(reads, 2);
  assert.deepEqual(clock.delays, []);
});

for (const wake of [19, 20, 65]) {
  test(`a 20 ms retry budget with a timer that fires at ${wake} ms`, async (t) => {
    const clock = retryClock(t, wake - 5);
    let reads = 0;
    let actions = 0;
    const result = stateprint.verify({
      read() {
        if (++reads <= 2) return { title: 'old' };
        assert.ok(clock.now < 20, 'must not start another read');
        clock.now += 10;
        return { title: 'new' };
      },
      action() { actions++; },
      expect: { saved: { title: 'new' } },
      timeoutMs: 20,
      intervalMs: 5,
    });
    if (wake < 20) {
      assert.equal((await result).attempts, 2);
      assert.equal(reads, 3);
    } else {
      await assert.rejects(result, (error) => {
        assert.equal(error.code, 'NOT_SAVED');
        assert.equal(error.report.attempts, 1);
        return true;
      });
      assert.equal(reads, 2);
    }
    assert.equal(actions, 1);
    assert.deepEqual(clock.delays, [5]);
  });
}

test('a match that finishes after the deadline still requires confirmation', async (t) => {
  const clock = retryClock(t);
  const snapshots = [[], [], ['a'], []];
  await assert.rejects(stateprint.verify({
    readAll() {
      if (snapshots.length === 2) clock.now += 20;
      return snapshots.shift();
    },
    action() {},
    expect: { created: ['a'] },
    timeoutMs: 20,
    intervalMs: 5,
    confirmAfterMs: 30,
  }), (error) => {
    assert.equal(error.code, 'NOT_CREATED');
    assert.equal(error.report.firstMatchAttempt, 2);
    assert.equal(error.report.attempts, 3);
    return true;
  });
  assert.deepEqual(clock.delays, [5, 30]);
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
        readAll: step,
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
    readAll: () => ['a', 'b'],
    action: () => {
      actions++;
    },
    expect: selected,
  };
  for (const removed of [[], null, ['a', 'a'], [NaN], [1.1], [null], [' '], [{}], [2 ** 53]]) {
    await assert.rejects(stateprint.verify({ ...check, expect: { removed } }), TypeError);
  }
  for (const opts of [{ action: null }, { readAll: [] }, { name: '  ' }]) {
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
  await assert.rejects(stateprint.verify({ ...check, readAll: () => ['a', 'b', 'b'] }), TypeError);
  assert.equal(actions, 0);
});

test('malformed reads are not evidence that the records disappeared', async () => {
  const values = [['a', 'b'], { error: 'offline' }];
  await assert.rejects(
    stateprint.verify({
      readAll: () => values.shift(),
      action: () => {},
      expect: selected,
    }),
    /readAll\(\) after the action must return an array of IDs or \{ ids, total \}/,
  );
});

test('lookup matches by ID and requires explicit absence for every target', async () => {
  const ids = ['a', 'b'];
  let reads = 0;
  const report = await stateprint.verify({
    expect: { removed: ids },
    lookup: async (targets) => {
      assert.ok(Object.isFrozen(targets));
      assert.deepEqual(targets, ['a', 'b']);
      const present = ++reads < 3;
      return [
        { id: 'b', present },
        { id: 'a', present: reads === 1 },
      ];
    },
    action() {
      ids.length = 0;
    },
    timeoutMs: 1000,
    intervalMs: 1,
  });
  assert.deepEqual(report.removed, ['a', 'b']);
  assert.equal(report.attempts, 2);
});

test('a missing lookup result cannot stand in for a deleted record', async () => {
  const ok = [
    { id: 'a', present: true },
    { id: 'b', present: true },
  ];
  for (const bad of [
    undefined,
    {},
    [],
    [ok[0]],
    [ok[1], ok[1]],
    [...ok, { id: 'a', present: false }],
    [null, ok[1]],
    [ok[0], { id: 'b', present: 0 }],
    [...ok, { id: 'c', present: true }],
    [ok[0], { id: 'other', present: false }],
  ]) {
    for (const failBefore of [true, false]) {
      let calls = 0;
      await assert.rejects(
        stateprint.verify({
          lookup: () => (failBefore || calls ? bad : ok),
          expect: selected,
          action() {
            calls++;
          },
          timeoutMs: 2000,
        }),
        TypeError,
      );
      assert.equal(calls, failBefore ? 0 : 1);
    }
  }
});

test('rejects ambiguous readers and the old implicit list before doing any work', async () => {
  const unexpected = () => assert.fail('must not run');
  for (const readers of [{ lookup: unexpected, readAll: unexpected }, { read: unexpected }]) {
    await assert.rejects(
      stateprint.verify({ ...readers, expect: selected, action: unexpected }),
      TypeError,
    );
  }
});

test('explicit absence skips the write and identifies the missing target', async () => {
  await assert.rejects(
    stateprint.verify({
      lookup: (ids) => ids.map((id) => ({ id, present: id !== 'b' })),
      action: () => assert.fail('already absent'),
      expect: selected,
    }),
    { code: 'MISSING_BEFORE', missingBefore: ['b'] },
  );
});
