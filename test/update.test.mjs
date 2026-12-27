import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint, StateprintError } from 'stateprint';

test('checks falsy values and ignores fields outside the expectation', async () => {
  const row = { count: 7, active: true, note: 'test', owner: 'abc', city: null, revision: 1 };
  const saved = { count: 0, active: false, note: '', owner: null };
  const result = await stateprint.verify({
    read: () => row,
    action() {
      Object.assign(row, saved, { revision: 2 });
    },
    expect: { saved, unchanged: ['city'] },
  });
  assert.deepEqual(result, {
    name: 'Save changes',
    attempts: 1,
    matched: Object.keys(saved),
    mismatched: [],
    changed: [],
    alreadyMatched: [],
  });
});

test('the server kept only one of two edits', async () => {
  const row = { title: 'old', hidden: false };
  await assert.rejects(
    stateprint.verify({
      read: () => row,
      action() {
        row.title = 'new';
      },
      expect: { saved: { title: 'new', hidden: true } },
    }),
    {
      code: 'PARTIAL_SAVE',
      report: {
        name: 'Save changes',
        attempts: 1,
        matched: ['title'],
        mismatched: ['hidden'],
        alreadyMatched: [],
        changed: [],
      },
    },
  );
});

test('a field that was already correct does not count as a successful write', async () => {
  await assert.rejects(
    stateprint.verify({
      read: () => ({ count: 1, enabled: false }),
      action: async () => ({ status: 200, error: 'invalid' }),
      expect: { saved: { enabled: true, count: 1 } },
    }),
    (error) => {
      assert.ok(error instanceof StateprintError);
      assert.equal(error.code, 'NOT_SAVED');
      assert.deepEqual(error.report.alreadyMatched, ['count']);
      assert.deepEqual(error.report.mismatched, ['enabled']);
      return true;
    },
  );
});

test('skips a write if the entire expectation was already satisfied', async () => {
  await assert.rejects(
    stateprint.verify({
      read: async () => ({ count: 0 }),
      action: () => assert.fail('must not run'),
      expect: { saved: { count: 0 } },
    }),
    { code: 'ALREADY_MATCHED', message: /Action skipped/ },
  );
});

test('compares against the latest server record even when the form is stale', async () => {
  const stale = { title: 'old', city: 'London' };
  const record = { ...stale, city: 'Paris' };
  const expect = { saved: { title: 'new' }, unchanged: ['city'] };
  await assert.rejects(
    stateprint.verify({
      read: () => record,
      action() {
        Object.assign(record, stale, expect.saved);
        expect.unchanged.length = 0;
        expect.saved.title = 'mutated';
      },
      expect,
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.deepEqual(error.report.changed, ['city']);
      assert.deepEqual(error.report.matched, ['title']);
      return true;
    },
  );
});

test('reports both kinds of mismatch without exposing field values', async () => {
  const row = { location: 'old-place', token: 'old-token', extra: 'secret' };
  await assert.rejects(
    stateprint.verify({
      read: () => row,
      action() {
        row.token = 'new-token';
      },
      expect: { saved: { location: 'new-place' }, unchanged: ['token'] },
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.deepEqual(error.report.changed, ['token']);
      assert.deepEqual(error.report.mismatched, ['location']);
      assert.doesNotMatch(
        error.stack + JSON.stringify(error),
        /old-place|new-place|secret|old-token|new-token|extra/,
      );
      return true;
    },
  );
});

test('retries the whole snapshot and never repeats the action', async () => {
  const states = [
    { n: 0, x: 1 },
    { n: 1, x: 2 },
    { n: 0, x: 1 },
    { n: 1, x: 1 },
  ];
  let writes = 0;
  const report = await stateprint.verify({
    read: async () => states.shift(),
    action() {
      writes++;
    },
    expect: { saved: { n: 1 }, unchanged: ['x'] },
    intervalMs: 1,
    timeoutMs: 1500,
  });
  assert.equal(writes, 1);
  assert.equal(report.attempts, 3);
});

test('invalid expectations and missing preconditions cannot dispatch a write', async () => {
  const action = () => assert.fail('must not run');
  for (const expect of [
    { saved: {} },
    { saved: null },
    { saved: { missing: null } },
    { saved: { x: NaN } },
    { saved: { x: undefined } },
    { saved: { x: [] } },
    { saved: { x: 1 }, unchanged: 'y' },
    { saved: { x: 1 }, unchanged: ['y', 'y'] },
    { saved: { x: 1 }, unchanged: ['x'] },
    { saved: { x: 1 }, unchanged: ['missing'] },
    { removed: [1], saved: { x: 1 } },
  ]) {
    await assert.rejects(
      stateprint.verify({ read: () => ({ x: 0, y: null }), action, expect }),
      TypeError,
    );
  }
});

test('fails immediately on missing or invalid data after a save', async () => {
  for (const invalid of [
    null,
    [],
    {},
    { x: 1 },
    { x: 1, y: Infinity },
    { x: 1, y: {} },
    Object.create({ x: 1, y: 0 }),
  ]) {
    const states = [{ x: 0, y: 0 }, invalid, { x: 1, y: 0 }];
    await assert.rejects(
      stateprint.verify({
        read: () => states.shift(),
        action() {},
        timeoutMs: 500,
        expect: { saved: { x: 1 }, unchanged: ['y'] },
      }),
      TypeError,
    );
    assert.equal(states.length, 1);
  }
});

test('a misspelled guard cannot silently disable the field check', async () => {
  const unexpected = () => assert.fail('must not run');
  await assert.rejects(
    stateprint.verify({
      read: unexpected,
      action: unexpected,
      expect: { saved: { name: 'Sam' }, unchaged: ['city'] },
    }),
    TypeError,
  );
});

test('flags a previously correct value that regressed during a save', async () => {
  for (const enabled of [false, true]) {
    let record = { enabled: false, count: 1 };
    await assert.rejects(
      stateprint.verify({
        read: () => record,
        action() {
          record = { enabled, count: 0 };
        },
        expect: { saved: { enabled: true, count: 1 } },
      }),
      (error) => {
        assert.equal(error.code, 'UNEXPECTED_CHANGE');
        assert.deepEqual(error.report.changed, ['count']);
        assert.deepEqual(error.report.mismatched, enabled ? ['count'] : ['enabled', 'count']);
        return true;
      },
    );
  }
});
