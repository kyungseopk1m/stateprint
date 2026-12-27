import { isBuiltin } from 'node:module';
import { expect, test } from 'playwright/test';
import { stateprint, StateprintError } from 'stateprint';

test.skip(!isBuiltin('node:sqlite'), 'Requires node:sqlite (Node 22.13+ or 24+)');

for (const cascade of [false, true]) {
  test(cascade ? 'a cascade also removes gamma' : 'only the selection disappears', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE docs (
          id TEXT PRIMARY KEY,
          parent TEXT REFERENCES docs(id) ON DELETE ${cascade ? 'CASCADE' : 'SET NULL'}
        );
        INSERT INTO docs VALUES ('alpha', NULL), ('beta', NULL), ('gamma', 'alpha');
      `);
      const listDocumentIds = () => db.prepare('SELECT id FROM docs').all().map(row => row.id);
      const deleteSelected = () => db.exec("DELETE FROM docs WHERE id IN ('alpha', 'beta')");

      async function check() {
        await stateprint.verify({
          readAll: listDocumentIds,
          action: deleteSelected,
          expect: { removed: ['alpha', 'beta'], retained: '*' },
        });
      }

      if (cascade) {
        const error = await check().catch(cause => cause);
        expect(error).toBeInstanceOf(StateprintError);
        expect(error).toMatchObject({
          code: 'UNEXPECTED_REMOVAL',
          report: { unexpectedlyRemoved: ['gamma'] },
        });
        expect(listDocumentIds()).toEqual([]);
      } else {
        await check();
        expect(listDocumentIds()).toEqual(['gamma']);
      }
    } finally {
      db.close();
    }
  });
}
