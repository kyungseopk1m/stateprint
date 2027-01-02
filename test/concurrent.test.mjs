import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateprint, ConcurrentEditError } from 'stateprint';

function fixture(scenario, replace = false) {
  const row = { text: 'private-old', active: false };
  const events = [];
  const tabs = [];
  const saved = (field) => (tab, value) => {
    events.push(field);
    tab[field] = value;
    if (replace) Object.assign(row, tab);
    else row[field] = value;
  };
  const check = {
    scenario,
    read() {
      events.push('read');
      return row;
    },
    open() {
      events.push('open');
      const tab = { ...row };
      tabs.push(tab);
      return tab;
    },
    inspect(tab) {
      events.push('inspect');
      return tab;
    },
    first: { field: 'text', value: 'private-new', save: saved('text') },
    second: { field: 'active', value: true, save: saved('active') },
    close(tab) {
      events.push('close' + tabs.indexOf(tab));
    },
  };
  return { check, row, events, tabs };
}

const run = stateprint.concurrentEdit;
test('each case checks the initial, intermediate and final state in order', async () => {
  assert.deepEqual(stateprint.editCases, [
    'serial:first',
    'serial:second',
    'stale:first',
    'stale:second',
  ]);
  for (const scenario of stateprint.editCases) {
    const { check, events } = fixture(scenario);
    const order = scenario.endsWith('first') ? ['text', 'active'] : ['active', 'text'];
    assert.deepEqual(await run(check), { scenario, order, attempts: [1, 1] });
    const stale = scenario.startsWith('stale');
    assert.deepEqual(events, [
      'read',
      'open',
      'inspect',
      ...(stale ? ['open', 'inspect'] : []),
      order[0],
      'read',
      ...(stale ? [] : ['open']),
      'inspect',
      order[1],
      'read',
      'close1',
      'close0',
    ]);
  }
});

test('replacing the record loses the earlier field only on stale saves', async () => {
  for (const scenario of stateprint.editCases) {
    const { check, events } = fixture(scenario, true);
    if (scenario.startsWith('serial')) await run(check);
    else
      await assert.rejects(run(check), (error) => {
        assert.ok(error instanceof ConcurrentEditError);
        assert.equal(error.code, 'OVERWRITTEN');
        assert.equal(error.confirmed, false);
        assert.equal(events.filter((e) => e === 'read').length, 3);
        assert.deepEqual(error.fields, [scenario.endsWith('first') ? 'text' : 'active']);
        assert.doesNotMatch(error.message + JSON.stringify(error), /private/);
        return true;
      });
  }
});

test('a stale tab that refreshed itself is inconclusive and must not write', async () => {
  const { check, events, row } = fixture('stale:first');
  check.inspect = () => row;
  await assert.rejects(run(check), { code: 'EDITOR_MISMATCH', fields: ['text'] });
  assert.ok(!events.includes('active'));
  assert.deepEqual(events.slice(-2), ['close1', 'close0']);
});

test('preconditions reject bad input, reused editors and unchanged targets before writes', async () => {
  for (const [override, reason] of [
    [{ scenario: 'typo' }, TypeError],
    [{ unexpected: true }, TypeError],
    [{ timeoutMs: 2_147_483_648 }, RangeError],
    [{ intervalMs: -1 }, RangeError],
    [{ intervalMs: 0 }, RangeError],
    [{ confirmAfterMs: 0.5 }, RangeError],
    [{ finalConfirmAfterMs: -1 }, RangeError],
    [{ finalConfirmAfterMs: 0.1 }, RangeError],
    [{ finalConfirmAfterMs: 2_147_483_648 }, RangeError],
    [{ finalConfirmAfterMs: null }, RangeError],
    [{ close: false }, TypeError],
    [{ read: () => ({ active: true }) }, TypeError],
    [{ read: () => ({ active: false, text: NaN }) }, TypeError],
    [{ inspect: () => ({ active: true, text: null }) }, { code: 'EDITOR_MISMATCH', phase: 'open' }],
    [{ first: { field: 'active', value: true, save() {} } }, TypeError],
    [{ first: { field: 'text', value: {}, save() {} } }, TypeError],
    [{ first: { field: 'text', value: 'new', fill: 1, save() {} } }, TypeError],
    [{ first: { field: 'text', value: 'private-old', save() {} } }, { code: 'ALREADY_MATCHED' }],
    [{ open: () => null }, TypeError],
  ]) {
    const { check, events } = fixture('stale:second');
    await assert.rejects(run({ ...check, ...override }), reason);
    assert.ok(!events.includes('active'));
  }
  const { check, events, row } = fixture('stale:first');
  await assert.rejects(run({ ...check, open: () => row }), /distinct editor/);
  assert.deepEqual(events, ['read', 'inspect', 'close-1']);
});

test('does not label a failed save or a different replacement as an overwrite', async () => {
  const { check, events } = fixture('serial:first');
  check.first.save = () => {};
  await assert.rejects(run(check), { code: 'FIRST_SAVE_MISMATCH' });
  assert.deepEqual(events, ['read', 'open', 'inspect', 'read', 'close0']);
  for (const text of ['private-new', 'third']) {
    const { check, row } = fixture('stale:first');
    check.second.save = () => {
      row.text = text;
      row.active = text === 'third';
    };
    await assert.rejects(run(check), { code: 'SECOND_SAVE_MISMATCH' });
  }
});

test('preserves app conflicts and closes both editors even if cleanup fails', async () => {
  for (const conflict of [true, false]) {
    const { check } = fixture('stale:second');
    const error = new Error('Conflict');
    const closed = [];
    if (conflict)
      check.first.save = () => {
        throw error;
      };
    check.close = (tab) => {
      closed.push(tab);
      throw new Error('close failed');
    };
    await assert.rejects(run(check), (e) => (conflict ? e === error : e.errors.length === 2));
    assert.equal(closed.length, 2);
  }
});

test('polls only persisted reads and confirms each write once', async () => {
  const { check, events, row } = fixture('stale:first');
  let reads = 0;
  const report = await run({
    ...check,
    intervalMs: 1,
    timeoutMs: 2000,
    confirmAfterMs: 1,
    read: () => (++reads === 2 ? { ...row, text: 'private-old' } : row),
  });
  assert.deepEqual(report.attempts, [3, 2]);
  assert.equal(events.filter((e) => e === 'text' || e === 'active').length, 2);
});

test('confirmation delays follow the save order in both directions', async () => {
  for (const scenario of stateprint.editCases) {
    for (const [first, final, attempts] of [[0, 1, [1, 2]], [1, 0, [2, 1]], [1, 2, [2, 3]], [2, 1, [2, 2]]]) {
      const { check, events } = fixture(scenario);
      const report = await run({ ...check, confirmAfterMs: first, finalConfirmAfterMs: final });
      assert.deepEqual(report.attempts, attempts);
      assert.equal(events.filter(e => e === 'text' || e === 'active').length, 2);
    }
  }
});

test('the final deadline includes the time spent on the intermediate read', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (resume, delay) => {
    now += delay;
    queueMicrotask(resume);
  });
  for (const latency of [0, 400, 900]) {
    const { check, row } = fixture('serial:first');
    const reads = [];
    now = 0;
    await run({
      ...check,
      confirmAfterMs: 1250,
      finalConfirmAfterMs: 2000,
      read() {
        reads.push(now);
        if (reads.length === 5) now += latency;
        return row;
      },
    });
    assert.deepEqual(reads, [0, 0, 1250, 1250, 2500, Math.max(3250, 2500 + latency)]);
  }
});

test('an extended final delay retains the earlier check for a temporary rollback', async () => {
  const { check, row, events } = fixture('stale:first');
  let reads = 0;
  await assert.rejects(run({
    ...check,
    confirmAfterMs: 1,
    finalConfirmAfterMs: 10,
    read: () => ++reads === 5 ? { ...row, text: 'private-old' } : row,
  }), { code: 'UNSTABLE_RESULT', phase: 'confirmation' });
  assert.equal(reads, 6);
  assert.equal(events.filter(e => e === 'text' || e === 'active').length, 2);
});

test('a final-only check requires a second observation before confirming a loss', async () => {
  const { check, row } = fixture('stale:first');
  let reads = 0;
  await assert.rejects(run({
    ...check,
    finalConfirmAfterMs: 1,
    read: () => ++reads === 4 ? { ...row, text: 'private-old' } : row,
  }), { code: 'UNSTABLE_RESULT', phase: 'confirmation' });
  assert.equal(reads, 5);
});

test('split input catches a refresh during typing before submitting a stale form', async () => {
  for (const scenario of stateprint.editCases) {
    for (const refresh of [false, true]) {
      const { check, row } = fixture(scenario, true);
      const writes = [];
      for (const edit of [check.first, check.second]) {
        edit.fill = (tab, value) => {
          if (refresh) Object.assign(tab, row);
          tab[edit.field] = value;
        };
        edit.save = (tab) => {
          writes.push(edit.field);
          Object.assign(row, tab);
        };
      }
      if (scenario.startsWith('serial')) await run(check);
      else if (refresh) {
        await assert.rejects(run(check), { code: 'EDITOR_MISMATCH', phase: 'filled' });
        assert.equal(writes.length, 1);
        continue;
      } else await assert.rejects(run(check), { code: 'OVERWRITTEN', phase: 'persisted' });
      assert.equal(writes.length, 2);
    }
  }
});

test('reports a rollback at confirmation without attempting the next save', async () => {
  const { check, events, row } = fixture('serial:first');
  let reads = 0;
  await assert.rejects(
    run({
      ...check,
      confirmAfterMs: 1,
      read: () => (++reads === 3 ? { ...row, text: 'private-old' } : row),
    }),
    { code: 'FIRST_SAVE_MISMATCH', phase: 'confirmation', fields: ['text'] },
  );
  assert.ok(!events.includes('active'));
});

test('malformed snapshots identify the source and field without showing values', async () => {
  const { check, row } = fixture('serial:first');
  await assert.rejects(run({ ...check, inspect: () => ({ text: 'private' }) }), {
    message: 'inspect() at open is missing field "active".',
  });
  let reads = 0;
  await assert.rejects(run({ ...check, read: () => (++reads === 3 ? {} : row) }), {
    message: 'read() after save 2 is missing field "text".',
  });
});

for (const scenario of stateprint.editCases) {
  test('requires the same loss on a fresh read in ' + scenario, async () => {
    const { check, row, events } = fixture(scenario);
    const first = scenario.endsWith(':first') ? 'text' : 'active';
    const previous = row[first];
    let reads = 0;
    await assert.rejects(
      run({
        ...check,
        confirmAfterMs: 1,
        read: () => (++reads === 4 ? { ...row, [first]: previous } : row),
      }),
      { code: 'UNSTABLE_RESULT', phase: 'confirmation', fields: [first] },
    );
    assert.equal(reads, 5);
    assert.equal(events.filter((e) => e === 'text' || e === 'active').length, 2);
    assert.deepEqual(events.slice(-2), ['close1', 'close0']);
  });
}

test('rechecks a loss first seen after both changes appeared to persist', async () => {
  for (const recovers of [true, false]) {
    const { check, row } = fixture('stale:first');
    let reads = 0;
    await assert.rejects(
      run({
        ...check,
        confirmAfterMs: 1,
        read() {
          reads++;
          if (reads === 5 || (reads === 6 && !recovers)) return { ...row, text: 'private-old' };
          return row;
        },
      }),
      {
        code: recovers ? 'UNSTABLE_RESULT' : 'OVERWRITTEN',
        phase: 'confirmation',
        confirmed: !recovers,
      },
    );
    assert.equal(reads, 6);
  }
});

test('a short confirmation delay cannot declare a loss before storage recovers', async () => {
  const { check, row, events } = fixture('stale:first');
  let reads = 0;
  let secondSave;
  await assert.rejects(
    run({
      ...check,
      timeoutMs: 200,
      confirmAfterMs: 5,
      read() {
        reads++;
        if (reads === 4) secondSave = performance.now();
        if (reads === 5 || (reads === 6 && performance.now() - secondSave < 150))
          return { ...row, text: 'private-old' };
        return row;
      },
    }),
    { code: 'UNSTABLE_RESULT', phase: 'confirmation' },
  );
  assert.equal(reads, 6);
  assert.equal(events.filter((e) => e === 'text' || e === 'active').length, 2);
});

test('propagates a failed loss confirmation without repeating either save', async () => {
  const { check, row, events } = fixture('stale:first', true);
  let reads = 0;
  const error = new Error('read failed');
  await assert.rejects(
    run({
      ...check,
      confirmAfterMs: 1,
      read() {
        if (++reads === 5) throw error;
        return row;
      },
    }),
    (e) => e === error,
  );
  assert.equal(events.filter((e) => e === 'text' || e === 'active').length, 2);
  assert.deepEqual(events.slice(-2), ['close1', 'close0']);
});

function textFixture(scenario) {
  const row = { name: 'Lee', city: 'London' };
  const saves = [];
  const closed = [];
  const field = (key) => (page) => ({
    inputValue: () => page[key],
    fill: (value) => {
      page[key] = value;
    },
  });
  const check = {
    scenario,
    open: () => ({ ...row }),
    read: () => ({ ...row }),
    first: { field: 'name', value: 'Sam', input: field('name') },
    second: { field: 'city', value: 'Oslo', input: field('city') },
    save(page) {
      assert.equal(arguments.length, 1);
      saves.push({ ...page });
      Object.assign(row, page);
    },
    close: (page) => closed.push(page),
    confirmAfterMs: 1,
  };
  return { check, row, saves, closed };
}

test('reuses the inputs and a single submit helper in either order', async () => {
  for (const scenario of stateprint.editCases) {
    const { check, saves, closed } = textFixture(scenario);
    const nameFirst = scenario.endsWith('first');
    if (scenario.startsWith('serial')) {
      await run(check);
      assert.deepEqual(saves[1], { name: 'Sam', city: 'Oslo' });
    } else {
      await assert.rejects(run(check), {
        code: 'OVERWRITTEN',
        fields: [nameFirst ? 'name' : 'city'],
        confirmed: true,
      });
    }
    assert.deepEqual(
      saves[0],
      nameFirst ? { name: 'Sam', city: 'London' } : { name: 'Lee', city: 'Oslo' },
    );
    assert.equal(saves.length, 2);
    assert.equal(closed.length, 2);
  }
});

test('rejects ambiguous text helpers before opening a tab', async () => {
  const { check } = textFixture('stale:first');
  let opens = 0;
  check.open = () => {
    opens++;
    return {};
  };
  for (const change of [
    { save: null },
    { inspect: () => ({}) },
    { second: { ...check.second, save() {} } },
    { first: { ...check.first, fill() {} } },
    { first: { ...check.first, input: null } },
    { first: { ...check.first, value: 3 } },
  ])
    await assert.rejects(run({ ...check, ...change }), TypeError);
  const { save, ...missing } = check;
  await assert.rejects(run(missing), /shared save/);
  await assert.rejects(run({ ...missing, inspect: () => ({}) }), /shared save/);
  await assert.rejects(run({ ...check, read: () => ({ name: 'Lee', city: null }) }), {
    message: 'read() before editing field "city" must be a string for text inputs.',
  });
  assert.equal(opens, 0);
});

test('checks both controls and refuses to submit a refreshed or miswired form', async () => {
  for (const mode of ['refresh', 'duplicate', 'missing fill', 'wrong value']) {
    const { check, row, saves, closed } = textFixture('stale:first');
    if (mode === 'refresh') {
      check.second.input = (page) => ({
        inputValue: () => page.city,
        fill: (city) => Object.assign(page, row, { city }),
      });
    } else if (mode === 'duplicate') {
      row.city = row.name;
      check.second.input = check.first.input;
    } else if (mode === 'missing fill') {
      check.second.input = (page) => ({ inputValue: () => page.city });
    } else {
      check.second.input = () => ({ inputValue: () => null, fill() {} });
    }
    const invalid = mode === 'missing fill' || mode === 'wrong value';
    await assert.rejects(
      run(check),
      invalid ? TypeError : { code: 'EDITOR_MISMATCH', phase: 'filled' },
    );
    assert.equal(saves.length, mode === 'refresh' ? 1 : 0);
    assert.equal(closed.length, invalid ? 1 : 2);
  }
});

test('propagates a shared save failure and skips the other edit', async () => {
  const { check, closed } = textFixture('stale:second');
  let saves = 0;
  const failure = new Error('second request failed');
  check.save = async () => {
    saves++;
    throw failure;
  };
  await assert.rejects(run(check), (error) => error === failure);
  assert.equal(saves, 1);
  assert.equal(closed.length, 2);
});

test('reports a field cleared by a save as a persisted mismatch', async () => {
  for (const at of [1, 2]) {
    const { check, row, saves } = textFixture('serial:first');
    const submit = check.save;
    check.save = (page) => {
      submit(page);
      if (saves.length === at) row.city = null;
    };
    await assert.rejects(run(check), {
      code: at === 1 ? 'FIRST_SAVE_MISMATCH' : 'SECOND_SAVE_MISMATCH',
      fields: ['city'],
      confirmed: at === 2,
    });
    assert.equal(saves.length, at);
  }
});

test('polls through a transient null after saving a text input', async () => {
  const { check, row, saves } = textFixture('serial:first');
  let pending = true;
  check.read = () => {
    if (pending && saves.length === 1) {
      pending = false;
      return { ...row, city: null };
    }
    return { ...row };
  };
  const result = await run({ ...check, timeoutMs: 2000, intervalMs: 1 });
  assert.deepEqual(result.attempts, [3, 2]);
  assert.equal(saves.length, 2);
});
