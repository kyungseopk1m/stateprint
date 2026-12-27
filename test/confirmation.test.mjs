import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint } from 'stateprint';

test('an update that initially matches can still roll back', async () => {
  const values = ['old', 'new', 'old', 'new'];
  let writes = 0;
  await assert.rejects(
    stateprint.verify({
      read: () => ({ title: values.shift() }),
      action() {
        writes++;
      },
      expect: { saved: { title: 'new' } },
      timeoutMs: 1000,
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'NOT_SAVED');
      assert.match(error.message, /Matched on read 1/);
      assert.deepEqual(error.report.mismatched, ['title']);
      assert.equal(error.report.firstMatchAttempt, 1);
      assert.equal(error.report.attempts, 2);
      return true;
    },
  );
  assert.equal(writes, 1);
  assert.deepEqual(values, ['new']);
});

test('confirmation starts at the first match, after any retries', async () => {
  const values = [[1], [1], [], []];
  const report = await stateprint.verify({
    readAll: () => values.shift(),
    action() {},
    expect: { removed: [1] },
    timeoutMs: 1000,
    intervalMs: 1,
    confirmAfterMs: 1,
  });
  assert.equal(report.attempts, 3);
  assert.equal(report.firstMatchAttempt, 2);
  assert.deepEqual(report.removed, [1]);
});

test('a deleted item reappears before the second lookup', async () => {
  const snapshots = [[1, 2], [], [2]];
  await assert.rejects(
    stateprint.verify({
      lookup(ids) {
        const present = snapshots.shift();
        return ids.map((id) => ({ id, present: present.includes(id) }));
      },
      action() {},
      expect: { removed: [1, 2] },
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'PARTIAL_REMOVAL');
      assert.deepEqual(error.report.remaining, [2]);
      assert.equal(error.report.firstMatchAttempt, 1);
      return true;
    },
  );
});

test('invalid confirmation delays never dispatch the action', async () => {
  for (const confirmAfterMs of [-1, NaN, 1.5, Infinity, 2 ** 31]) {
    await assert.rejects(
      stateprint.verify({
        readAll: () => [1],
        action: () => assert.fail('must not run'),
        expect: { removed: [1] },
        confirmAfterMs,
      }),
      RangeError,
    );
  }
});

test('uses the configured delay between the match and the confirmation', async (t) => {
  const events = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    events.push(delay);
    queueMicrotask(() => {
      events.push('elapsed');
      callback();
    });
  });
  const snapshots = [['id'], [], []];
  await stateprint.verify({
    readAll() {
      events.push('read');
      return snapshots.shift();
    },
    action() {
      events.push('click');
    },
    expect: { removed: ['id'] },
    intervalMs: 5,
    confirmAfterMs: 250,
  });
  assert.deepEqual(events, ['read', 'click', 'read', 250, 'elapsed', 'read']);
});
