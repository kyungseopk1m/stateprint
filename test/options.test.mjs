import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint } from 'stateprint';

const scenarios = [
  ['save', 'read', { saved: { name: 'Sam' } }, { unchanged: '*' }],
  ['import', 'readAll', { created: [2] }, { retained: '*' }],
  ['delete', 'lookup', { removed: [1] }, { retained: [2] }],
  ['membership', 'readAll', { unchanged: '*' }, { confirmAfterMS: 50 }],
];

for (const [name, reader, expect, extra] of scenarios) {
  test(`${name} rejects misplaced or misspelled options before any callback`, async () => {
    const unexpected = () => assert.fail('must not run');
    for (const options of [extra, { confirmAfter: 10 }, { timeOutMs: 20 }, { interval: 5 }]) {
      const guard = Object.keys(options)[0];
      const message = ['unchanged', 'retained'].includes(guard)
        ? /expect\.unchanged.*expect\.retained/
        : /confirmAfterMs/;
      await assert.rejects(
        stateprint.verify({ [reader]: unexpected, action: unexpected, expect, ...options }),
        { name: 'TypeError', message },
      );
    }
  });
}

test('pass only the check from a fixture that carries metadata', async () => {
  let rows = [1];
  const fixture = {
    caseId: 7,
    readAll: () => rows,
    action() { rows = []; },
    expect: { removed: [1] },
  };
  await assert.rejects(stateprint.verify(fixture), TypeError);
  assert.deepEqual(rows, [1]);
  const { caseId, ...check } = fixture;
  const report = await stateprint.verify(check);
  assert.deepEqual(report.removed, [1]);
});

test('a class fixture can keep its methods and private state', async () => {
  class Fixture {
    caseId = 7;
    #ids = [1];
    get confirmAfterMs() { return 1; }
    expect = { removed: [1] };
    readAll() { return this.#ids; }
    action() { this.#ids = []; }
  }
  const fixture = new Fixture();
  const { caseId, ...check } = fixture;
  await assert.rejects(stateprint.verify(check), /Provide an action function/);
  assert.deepEqual(fixture.readAll(), [1]);
  const report = await stateprint.verify({
    readAll: () => fixture.readAll(),
    action: () => fixture.action(),
    expect: fixture.expect,
    confirmAfterMs: fixture.confirmAfterMs,
  });
  assert.equal(report.firstMatchAttempt, 1);
  assert.equal(report.attempts, 2);
  assert.deepEqual(fixture.readAll(), []);
});

test('unknown check options are never read or included in diagnostics', async () => {
  const check = {
    readAll: () => [1],
    action() { assert.fail('must not write'); },
    expect: { removed: [1] },
  };
  Object.defineProperty(check, 'private-key', { get() { assert.fail('private-value'); } });
  await assert.rejects(stateprint.verify(check), (error) => {
    assert.ok(error instanceof TypeError);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});
