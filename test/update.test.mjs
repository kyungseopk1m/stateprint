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

test('an undefined field guard stops the check before it reads or writes', async () => {
  for (const options of [{}, { compare: 'json' }]) {
    const calls = [];
    const check = {
      ...options,
      read() { calls.push('read'); return { name: 'Lee', city: 'Paris' }; },
      action() { calls.push('write'); },
      expect: { saved: { name: 'Sam' }, unchanged: undefined },
    };
    await assert.rejects(stateprint.verify(check), {
      name: 'TypeError', message: /expect\.unchanged/,
    });
    assert.deepEqual(calls, []);
  }
});

test('omitting unchanged or passing an empty array protects no other fields', async () => {
  for (const guard of [{}, { unchanged: [] }]) {
    let row = { name: 'Lee', city: 'Paris' };
    const report = await stateprint.verify({
      read: () => row,
      action() { row = { name: 'Sam', city: 'London' }; },
      expect: { saved: { name: 'Sam' }, ...guard },
    });
    assert.deepEqual(report.matched, ['name']);
    assert.deepEqual(report.changed, []);
  }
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

test("unchanged: '*' compares every other field in a flat snapshot", async () => {
  const row = { name: 'Lee', city: null, count: 0, active: false, note: '' };
  const report = await stateprint.verify({
    read: () => row,
    action() {
      row.name = 'Sam';
    },
    expect: { saved: { name: 'Sam' }, unchanged: '*' },
  });
  assert.deepEqual(report.matched, ['name']);
  assert.deepEqual(report.changed, []);
});

test('detects changed, removed and added fields without exposing their values', async () => {
  const row = Object.assign(Object.create(null), {
    name: 'Lee',
    city: 'Paris',
    count: 0,
    active: false,
  });
  await assert.rejects(
    stateprint.verify({
      read: () => row,
      action() {
        row.name = 'Sam';
        row.city = 'London';
        delete row.count;
        row.active = true;
        row.__proto__ = null;
        row['new field'] = '';
      },
      expect: { saved: { name: 'Sam', active: false }, unchanged: '*' },
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.deepEqual(error.report.changed, ['city', 'count', 'active', '__proto__', 'new field']);
      assert.deepEqual(error.report.mismatched, ['active']);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /Lee|Sam|Paris|London/);
      return true;
    },
  );
});

test('wildcard checks ignore inherited, hidden and symbol fields', async () => {
  const record = Object.create({ inherited: {} });
  const key = Symbol('internal');
  Object.defineProperty(record, 'hidden', { value: {}, writable: true });
  record.name = 'Lee';
  const report = await stateprint.verify({
    read: () => record,
    action() {
      record.name = 'Sam';
      record[key] = {};
      record.hidden = false;
    },
    expect: { saved: { name: 'Sam' }, unchanged: '*' },
  });
  assert.deepEqual(report.changed, []);
});

test('a key added only on the confirmation read still fails the check', async () => {
  const rows = [{ n: 0 }, { n: 1 }, { n: 1, extra: null }];
  await assert.rejects(
    stateprint.verify({
      read: () => rows.shift(),
      action() {},
      expect: { saved: { n: 1 }, unchanged: '*' },
      confirmAfterMs: 1,
    }),
    (error) => {
      assert.equal(error.code, 'UNEXPECTED_CHANGE');
      assert.equal(error.report.firstMatchAttempt, 1);
      assert.deepEqual(error.report.changed, ['extra']);
      return true;
    },
  );
});

test('wildcard checks reject incomplete or non-scalar reads before and after the write', async () => {
  for (const invalid of [
    null,
    [],
    {},
    Object.defineProperty({}, 'n', { value: 1 }),
    { n: 1, extra: { token: 'private-token' } },
    { n: 1, extra: [] },
    { n: 1, extra: undefined },
    { n: 1, extra: NaN },
    { n: undefined },
  ]) {
    for (const failBefore of [true, false]) {
      let writes = 0;
      await assert.rejects(
        stateprint.verify({
          read: () => (failBefore || writes ? invalid : { n: 0 }),
          action() {
            writes++;
          },
          expect: { saved: { n: 1 }, unchanged: '*' },
        }),
        (error) => {
          assert.ok(error instanceof TypeError);
          assert.doesNotMatch(error.message, /private-token/);
          return true;
        },
      );
      assert.equal(writes, failBefore ? 0 : 1);
    }
  }
});
