import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { stateprint } from 'stateprint';
import { expectReport, openDocuments } from './documents.mjs';

const ids = ['alpha', 'beta'];

test('bulk delete returns HTTP 201 and shows the same toast in all three cases', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [scenario, changed, code] of [
    ['both deleted', [], null],
    ['one stale revision', ['beta'], 'PARTIAL_REMOVAL'],
    ['two stale revisions', ['alpha', 'beta'], 'NOT_REMOVED'],
  ]) {
    await t.test(scenario, async (t) => {
      const { revisions, writes, lookup, readAll, click } = await openDocuments(t, browser, {
        ids,
      });

      // Another client saves these documents after the browser fetched their revisions.
      for (const id of changed) revisions.set(id, 2);

      const result = stateprint.verify({
        name: 'Delete selected documents',
        lookup,
        action: () => click('delete'),
        expect: { removed: ids },
      });

      const report = await expectReport(result, code);
      assert.deepEqual(report.remaining, changed);
      assert.deepEqual(
        report.removed,
        ids.filter((id) => !changed.includes(id)),
      );
      assert.equal(writes.length, 1);
      assert.deepEqual(
        writes[0].filter((row) => row.error).map((row) => row.id),
        changed,
      );
      assert.deepEqual(await readAll(), changed);
    });
  }
});

test('deleting the selection should leave unrelated documents intact', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const retained of [['gamma'], '*']) {
    for (const cascade of [false, true]) {
      const scenario = cascade ? 'also deletes gamma' : 'retains gamma';
      await t.test(`retained ${JSON.stringify(retained)} · ${scenario}`, async (t) => {
        const docs = await openDocuments(t, browser, { ids, cascade });
        // A new document appeared after the browser selected alpha and beta.
        docs.revisions.set('gamma', 1);
        const result = stateprint.verify({
          ...(retained === '*' ? { readAll: docs.readAll } : { lookup: docs.lookup }),
          action: () => docs.click('delete'),
          expect: { removed: ids, retained },
        });
        const report = await expectReport(result, cascade ? 'UNEXPECTED_REMOVAL' : null);
        assert.deepEqual(report.removed, ids);
        assert.deepEqual(report.unexpectedlyRemoved, cascade ? ['gamma'] : []);
        if (retained !== '*') {
          assert.equal(docs.lookups.length, 2);
          for (const keys of docs.lookups) assert.deepEqual(keys.toSorted(), [...ids, 'gamma']);
        }
        assert.deepEqual(docs.writes, [ids.map((id) => ({ id, ok: true }))]);
        assert.deepEqual(await docs.readAll(), cascade ? [] : ['gamma']);
      });
    }
  }
});
