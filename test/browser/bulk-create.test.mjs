import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { stateprint } from 'stateprint';
import { expectReport, openDocuments } from './documents.mjs';

test('bulk create checks each target before and after a single request', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const targets = ['alpha', 'beta'];
  for (const reader of ['lookup', 'readAll']) {
    for (const [capacity, code] of [
      [2, null],
      [1, 'PARTIAL_CREATION'],
      [0, 'NOT_CREATED'],
    ]) {
      await t.test(`${reader} with capacity ${capacity}`, async (t) => {
        const docs = await openDocuments(t, browser, { capacity });
        const created = targets.slice(0, capacity);
        const missing = targets.slice(capacity);
        const result = stateprint.verify({
          [reader]: docs[reader],
          action: () => docs.click('create'),
          expect: { created: targets },
        });

        const report = await expectReport(result, code);
        assert.deepEqual(report.created, created);
        assert.deepEqual(report.missing, missing);
        assert.deepEqual(await docs.readAll(), created);
        assert.deepEqual(docs.writes, [
          targets.map((id) => (missing.includes(id) ? { id, error: 'quota' } : { id, ok: true })),
        ]);
      });
    }
  }

  await t.test('an existing document prevents the entire write', async (t) => {
    const docs = await openDocuments(t, browser, { ids: ['beta'] });
    const result = stateprint.verify({
      lookup: docs.lookup,
      action: () => docs.click('create'),
      expect: { created: targets },
    });
    const report = await expectReport(result, 'ALREADY_PRESENT');
    assert.deepEqual(report.alreadyPresent, ['beta']);
    assert.deepEqual(report.created, []);
    assert.deepEqual(await docs.readAll(), ['beta']);
    assert.deepEqual(docs.writes, []);
  });
});
