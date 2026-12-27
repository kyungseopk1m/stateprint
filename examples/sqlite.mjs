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

async function removeDocument(operation, filtered) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, archived INTEGER DEFAULT 0);
      INSERT INTO docs (id) VALUES (1), (2);
    `);
    const visible = db.prepare('SELECT id FROM docs WHERE archived = 0 ORDER BY id');
    const count = db.prepare('SELECT COUNT(*) AS total FROM docs WHERE archived = 0');
    const find = db.prepare('SELECT id FROM docs WHERE id = ?');
    function readAll() {
      return { ids: visible.all().map(row => row.id), total: count.get().total };
    }
    function lookup(ids) {
      return ids.map(id => ({ id, present: find.get(id) !== undefined }));
    }

    let code = 'PASS';
    try {
      await stateprint.verify({
        ...(filtered ? { readAll } : { lookup }),
        action() {
          if (operation === 'archive') db.exec('UPDATE docs SET archived = 1 WHERE id = 1');
          else db.exec('DELETE FROM docs WHERE id = 1');
        },
        expect: { removed: [1], retained: [2] },
      });
    } catch (error) {
      if (!(error instanceof StateprintError)) throw error;
      assert.deepEqual(error.report.remaining, [1]);
      code = error.code;
    }
    const stored = db.prepare('SELECT id FROM docs ORDER BY id').all().map(row => row.id);
    assert.deepEqual(visible.all().map(row => row.id), [2]);
    return { code, stored };
  } finally {
    db.close();
  }
}

for (const [operation, filtered, expected] of [
  ['archive', true, 'PASS'],
  ['archive', false, 'NOT_REMOVED'],
  ['delete', false, 'PASS'],
]) {
  const { code, stored } = await removeDocument(operation, filtered);
  assert.equal(code, expected);
  assert.deepEqual(stored, operation === 'archive' ? [1, 2] : [2]);
  const label = operation === 'archive' ? 'Archive' : 'Delete';
  const source = filtered ? 'filtered list' : 'ID lookup';
  console.log(`${label}, ${source} · ${code} · Stored IDs ${JSON.stringify(stored)}`);
}
