import assert from 'node:assert/strict';
import test from 'node:test';
import { StateprintError, stateprint } from 'stateprint';

const expect = { unchanged: '*' };

test('an unchanged collection can be empty or reordered', async () => {
  for (const ids of [[], [1, '1', 'tag']]) {
    let writes = 0;
    const report = await stateprint.verify({
      readAll: () => ({ ids, total: ids.length }),
      action() { writes++; ids.reverse(); },
      expect,
    });
    assert.equal(writes, 1);
    assert.equal(report.attempts, 1);
    assert.deepEqual(report.unexpectedlyAdded, []);
    assert.deepEqual(report.unexpectedlyRemoved, []);
  }
});

test('a shared reader can leave lookup undefined', async () => {
  const report = await stateprint.verify({
    readAll: () => [1],
    lookup: undefined,
    action() {},
    expect,
  });
  assert.equal(report.attempts, 1);
});

test('removing an unknown tag can create a new tag without touching the original tags', async () => {
  const ids = ['keep', 'private'];
  await assert.rejects(
    stateprint.verify({
      readAll: () => ids,
      action() { ids.push('typo-tag'); },
      expect,
    }),
    (error) => {
      assert.ok(error instanceof StateprintError);
      assert.equal(error.code, 'COLLECTION_CHANGED');
      assert.deepEqual(error.report.unexpectedlyAdded, ['typo-tag']);
      assert.deepEqual(error.report.unexpectedlyRemoved, []);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /keep|private/);
      return true;
    },
  );
});

test('a replacement with the same count is still a membership change', async () => {
  const ids = [0, 'other'];
  await assert.rejects(
    stateprint.verify({
      readAll: () => ({ ids, total: 2 }),
      action() { ids[0] = '0'; },
      expect,
    }),
    (error) => {
      assert.equal(error.code, 'COLLECTION_CHANGED');
      assert.deepEqual(error.report.unexpectedlyAdded, ['0']);
      assert.deepEqual(error.report.unexpectedlyRemoved, [0]);
      return true;
    },
  );
});

test('retry a stale list without repeating the action', async () => {
  const snapshots = [[1], [], [1]];
  let writes = 0;
  const result = await stateprint.verify({
    readAll: () => snapshots.shift(),
    action() { writes++; },
    expect,
    timeoutMs: 1000,
    intervalMs: 1,
  });
  assert.equal(result.attempts, 2);
  assert.equal(writes, 1);
});

test('a protected collection can shrink after the first match', async () => {
  const snapshots = [[1, 2], [1, 2], [2], [1, 2]];
  let writes = 0;
  await assert.rejects(
    stateprint.verify({
      readAll: () => snapshots.shift(),
      action() { writes++; },
      expect,
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'COLLECTION_CHANGED');
      assert.deepEqual(error.report.unexpectedlyAdded, []);
      assert.deepEqual(error.report.unexpectedlyRemoved, [1]);
      assert.equal(error.report.attempts, 2);
      assert.equal(error.report.firstMatchAttempt, 1);
      return true;
    },
  );
  assert.equal(writes, 1);
  assert.deepEqual(snapshots, [[1, 2]]);
});

test('only an explicit wildcard and a complete list authorize this action', async () => {
  const unexpected = () => assert.fail('must not run');
  for (const check of [
    { lookup: unexpected, expect },
    { read: unexpected, expect },
    { readAll: unexpected, lookup: unexpected, expect },
    { readAll: unexpected, expect: { unchanged: [] } },
    { readAll: unexpected, expect: { unchanged: ['a'] } },
    { readAll: unexpected, expect: { unchanged: undefined } },
    { readAll: unexpected, expect: { ...expect, created: ['a'] } },
    { readAll: unexpected, expect: { ...expect, removed: ['a'] } },
    { readAll: unexpected, expect: { ...expect, retained: '*' } },
    { readAll: unexpected, expect: { ...expect, saved: { name: 'X' } } },
    { readAll: () => ['a', 'a'], expect },
    { readAll: () => ({ ids: [], total: 1 }), expect },
  ]) {
    await assert.rejects(stateprint.verify({ ...check, action: unexpected }), TypeError);
  }
});

test('an incomplete final page is a read error, not a deletion', async () => {
  const pages = [{ ids: [1], total: 1 }, { ids: [], total: 1 }];
  await assert.rejects(
    stateprint.verify({ readAll: () => pages.shift(), action() {}, expect }),
    /Count mismatch in readAll\(\) after the action/,
  );
  assert.equal(pages.length, 0);
});
