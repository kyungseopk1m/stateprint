import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { stateprint, StateprintError } from 'stateprint';

async function importProducts(sku, expect) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT UNIQUE);
      INSERT INTO products VALUES (1, 'blue');
    `);
    const insert = db.prepare("INSERT OR REPLACE INTO products VALUES (2, 'red'), (3, ?)");
    const select = db.prepare('SELECT id FROM products ORDER BY id');
    const readAll = () => select.all().map((row) => row.id);

    try {
      const report = await stateprint.verify({
        readAll,
        action() { insert.run(sku); },
        expect,
      });
      assert.deepEqual(report.created, [2, 3]);
      return { code: 'PASS', ids: readAll() };
    } catch (error) {
      if (!(error instanceof StateprintError)) throw error;
      assert.deepEqual(error.report.created, [2, 3]);
      assert.deepEqual(error.report.unexpectedlyRemoved, [1]);
      return { code: error.code, ids: readAll() };
    }
  } finally {
    db.close();
  }
}

const created = [2, 3];
const guarded = { created, retained: '*' };
const fresh = await importProducts('green', guarded);
// Reusing the unique SKU 'blue' replaces product 1 with product 3.
const unchecked = await importProducts('blue', { created });
const checked = await importProducts('blue', guarded);

assert.deepEqual(fresh, { code: 'PASS', ids: [1, 2, 3] });
assert.deepEqual(unchecked, { code: 'PASS', ids: [2, 3] });
assert.deepEqual(checked, { code: 'UNEXPECTED_REMOVAL', ids: [2, 3] });

console.log('New SKUs, with retained ·', fresh.code, '· IDs', JSON.stringify(fresh.ids));
console.log('Reused SKU, created only ·', unchecked.code, '· IDs', JSON.stringify(unchecked.ids));
console.log('Reused SKU, with retained ·', checked.code, '· IDs', JSON.stringify(checked.ids));
