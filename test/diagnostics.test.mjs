import assert from 'node:assert/strict';
import test from 'node:test';
import { stateprint, StateprintError } from 'stateprint';

async function failure(check) {
  try {
    await stateprint.verify(check);
  } catch (error) {
    assert.ok(error instanceof StateprintError);
    return error;
  }
  assert.fail('Expected a failed check');
}

test('one missing write uses a singular noun', async () => {
  for (const kind of ['created', 'removed']) {
    const error = await failure({
      readAll: () => kind === 'created' ? [] : [1],
      action() {},
      expect: { [kind]: [1] },
    });
    assert.match(error.message, kind === 'created'
      ? /Expected 1 creation, observed 0\./
      : /Expected 1 deletion, observed 0\./);
  }
});

test('a batch failure names the one problem and keeps the full report', async () => {
  const ids = Array.from({ length: 5000 }, (_, i) => i + 1);
  for (const kind of ['created', 'removed']) {
    const create = kind === 'created';
    let rows = create ? [] : ids;
    const error = await failure({
      readAll: () => rows,
      action() { rows = create ? ids.slice(0, -1) : [5000]; },
      expect: { [kind]: ids },
    });
    assert.equal(error.code, create ? 'PARTIAL_CREATION' : 'PARTIAL_REMOVAL');
    assert.ok(error.message.includes(create ? 'Still missing: [5000]' : 'Still present: [5000]'));
    assert.ok(error.message.includes('[1,2,3,4,5] (+4994 more)'));
    assert.ok(error.message.includes('error.report'));
    assert.ok(error.message.length < 240);
    assert.deepEqual(error.report[kind], ids.slice(0, -1));
    assert.deepEqual(error.report[create ? 'missing' : 'remaining'], [5000]);
  }
});

test('a long precondition failure points to the skipped IDs', async () => {
  const ids = [1, 2, 3, 4, 5, 6];
  const error = await failure({
    readAll: () => [],
    action() { assert.fail('must not write'); },
    expect: { removed: ids },
  });
  assert.equal(error.code, 'MISSING_BEFORE');
  assert.match(error.message, /Already absent: \[1,2,3,4,5\] \(\+1 more\)/);
  assert.ok(error.message.endsWith('Full lists in error.missingBefore.'));
  assert.deepEqual(error.missingBefore, ids);
});

test('field reports keep every key and omit their values', async () => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
  const row = Object.fromEntries(keys.map(key => [key, 'sensitive']));
  const saved = Object.fromEntries(keys.map(key => [key, 'expected']));
  const error = await failure({ read: () => row, action() {}, expect: { saved } });
  assert.match(error.message, /Did not match: \["a","b","c","d","e"\] \(\+1 more\)/);
  assert.doesNotMatch(error.message + JSON.stringify(error.report), /sensitive|expected/);
  assert.deepEqual(error.report.mismatched, keys);
});

test('long IDs are omitted whole, including after JSON escaping', async () => {
  const long = 'very-long-' + '\n'.repeat(101);
  const short = 'a"b\nc';
  const error = await failure({
    readAll: () => [],
    action() {},
    expect: { created: [long, short, 4] },
  });
  assert.ok(error.message.includes(JSON.stringify([short, 4]) + ' (+1 more)'));
  assert.doesNotMatch(error.message, /very-long/);
  assert.deepEqual(error.report.missing, [long, short, 4]);
});

test('a list with no printable entries cannot be mistaken for an empty list', async () => {
  const id = 'x'.repeat(5000);
  const error = await failure({
    readAll: () => [id],
    action() {},
    expect: { removed: [id] },
  });
  assert.ok(error.message.includes('Still present: (1 omitted)'));
  assert.ok(error.message.length < 170);
  assert.deepEqual(error.report.remaining, [id]);
});

test('the fifth item still fits without a footer or suffix', async () => {
  const ids = [0, '0', 1, 2, '3'];
  const error = await failure({ readAll: () => ids, action() {}, expect: { removed: ids } });
  assert.equal(error.message, [
    'Delete records',
    'Expected 5 deletions, observed 0.',
    'Still present: [0,"0",1,2,"3"]',
    'Removed: []',
  ].join('\n'));
});

test('the limit includes JSON punctuation and leaves individual IDs intact', async () => {
  const atLimit = 'a'.repeat(196);
  const error = await failure({
    readAll: () => [],
    action() {},
    expect: { created: [atLimit, 1] },
  });
  assert.ok(error.message.includes('Still missing: ' + JSON.stringify([atLimit]) + ' (+1 more)'));
  assert.deepEqual(error.report.missing, [atLimit, 1]);
  const almost = 'a'.repeat(195);
  const oneTooMany = await failure({
    readAll: () => [],
    action() {},
    expect: { created: [almost, 1] },
  });
  assert.ok(oneTooMany.message.includes('Still missing: ' + JSON.stringify([almost]) + ' (+1 more)'));
});

test('both sides of a collection change get their own sample', async () => {
  const before = [1, 2, 3, 4, 5, 6];
  const after = [7, 8, 9, 10, 11, 12, 13];
  let rows = before;
  const error = await failure({
    readAll: () => rows,
    action() { rows = after; },
    expect: { unchanged: '*' },
  });
  assert.equal(error.message, [
    'Check collection',
    'Added: [7,8,9,10,11] (+2 more)',
    'Removed: [1,2,3,4,5] (+1 more)',
    'Full lists in error.report.',
  ].join('\n'));
  assert.deepEqual(error.report.unexpectedlyAdded, after);
  assert.deepEqual(error.report.unexpectedlyRemoved, before);
});

test('a skipped import points to each shortened list, and only those lists', async () => {
  const created = [1, 2, 3, 4, 5, 6];
  for (const retained of [undefined, [7], [7, 8, 9, 10, 11, 12]]) {
    const error = await failure({
      readAll: () => created,
      action() { assert.fail('must not write'); },
      expect: retained ? { created, retained } : { created },
    });
    assert.equal(error.code, retained ? 'MISSING_BEFORE' : 'ALREADY_PRESENT');
    assert.ok(error.message.includes('Already present: [1,2,3,4,5] (+1 more)'));
    assert.deepEqual(error.report.alreadyPresent, created);
    const location = retained?.length > 5 ? 'error.missingBefore and error.report' : 'error.report';
    assert.ok(error.message.endsWith(`Full lists in ${location}.`));
  }
});

test('a longer list of lost records stays available for both write modes', async () => {
  const lost = [1, 2, 3, 4, 5, 6];
  for (const kind of ['created', 'removed']) {
    const create = kind === 'created';
    let rows = create ? lost : [0, ...lost];
    const error = await failure({
      readAll: () => rows,
      action() { rows = create ? [0] : []; },
      expect: { [kind]: [0], retained: '*' },
    });
    assert.equal(error.code, 'UNEXPECTED_REMOVAL');
    assert.ok(error.message.includes('Expected to stay present: [1,2,3,4,5] (+1 more)'));
    assert.deepEqual(error.report.unexpectedlyRemoved, lost);
  }
});

test('changed, matched and initially matching fields all use the same limit', async () => {
  const fields = ['a', 'b', 'c', 'd', 'e', 'f'];
  const make = (keys, value) => Object.fromEntries(keys.map(key => [key, value]));
  const saved = make(fields, 1);
  const skipped = await failure({
    read: () => saved,
    action() { assert.fail('must not write'); },
    expect: { saved },
  });
  assert.ok(skipped.message.includes('Already matched: ["a","b","c","d","e"] (+1 more)'));
  assert.deepEqual(skipped.report.alreadyMatched, fields);

  const other = fields.map(key => key.toUpperCase());
  let row = make([...fields, ...other], 0);
  const error = await failure({
    read: () => row,
    action() { row = make([...fields, ...other], 1); },
    expect: { saved, unchanged: '*' },
  });
  assert.ok(error.message.includes('Expected to stay unchanged: ["A","B","C","D","E"] (+1 more)'));
  assert.ok(error.message.includes('Matched: ["a","b","c","d","e"] (+1 more)'));
  assert.deepEqual(error.report.changed, other);
  assert.deepEqual(error.report.matched, fields);
});
