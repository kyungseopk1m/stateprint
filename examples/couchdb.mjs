import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { stateprint, StateprintError } from 'stateprint';

// CouchDB 3.5.4 ships Fauxton 1.3.9.
const image = 'couchdb@sha256:5f8a06dd9abc87a90bebd86aee882d402314d68ebc3149b916f82677d63ade8e';
const ids = ['alpha', 'beta'];

// A validation rule lets one document fail without aborting the whole batch.
async function createDocuments(client) {
  const db = '/imports';
  assert.equal((await client.put(db)).status(), 201);
  const rule = await client.put(db + '/_design/imports', {
    data: {
      validate_doc_update:
        'function(doc) { if (!doc.title) throw { forbidden: "A title is required" }; }',
    },
  });
  assert.equal(rule.status(), 201);

  async function readAll() {
    const response = await client.get(db + '/_all_docs');
    assert.equal(response.status(), 200);
    const { rows, total_rows } = await response.json();
    assert.equal(rows.length, total_rows);
    return rows.map(({ id }) => id);
  }

  for (const complete of [true, false]) {
    const keys = complete ? ['one', 'two'] : ['three', 'four'];
    const docs = [{ _id: keys[0], title: 'First' }, { _id: keys[1] }];
    if (complete) docs[1].title = 'Second';
    const result = stateprint.verify({
      readAll,
      async action() {
        const response = await client.post(db + '/_bulk_docs', { data: { docs } });
        assert.equal(response.status(), 201);
        const rows = await response.json();
        assert.equal(rows[0].ok, true);
        if (complete) assert.equal(rows[1].ok, true);
        else assert.equal(rows[1].error, 'forbidden');
      },
      expect: { created: keys },
    });

    if (complete) {
      assert.deepEqual((await result).created, keys);
      console.log('Import · HTTP 201 · PASS');
    } else {
      await assert.rejects(result, (error) => {
        if (!(error instanceof StateprintError)) throw error;
        assert.equal(error.code, 'PARTIAL_CREATION');
        assert.deepEqual(error.report.created, ['three']);
        assert.deepEqual(error.report.missing, ['four']);
        console.log('Import · HTTP 201 · PARTIAL_CREATION · Still missing: ["four"]');
        return true;
      });
    }
  }
}

async function run(context, conflict) {
  const db = conflict ? 'stale' : 'fresh';
  const client = context.request;
  assert.equal((await client.put('/' + db)).status(), 201);
  async function write(id, rev) {
    const response = await client.put(`/${db}/${id}`, {
      data: { _rev: rev, title: rev ? 'Edited elsewhere' : id },
    });
    assert.equal(response.status(), 201);
    return (await response.json()).rev;
  }
  const [alpha] = await Promise.all(ids.map((id) => write(id)));
  const page = await context.newPage();
  await page.goto(`/_utils/#/database/${db}/_all_docs`);
  await page.locator('#checkbox-beta').waitFor();
  await page.getByRole('checkbox').first().check();
  assert.equal(await page.locator('input[id^=checkbox-]:checked').count(), 2);

  // A second writer changes alpha after the browser selected its revision.
  if (conflict) await write('alpha', alpha);

  async function lookup(keys) {
    const response = await client.post(`/${db}/_all_docs`, { data: { keys } });
    assert.equal(response.status(), 200);
    const { rows } = await response.json();
    return rows.map(({ id, key, value, error }) => {
      assert.ok(!error && id === key && typeof value?.rev === 'string' && value.rev.length);
      // CouchDB returns a tombstone for a deleted document.
      if ('deleted' in value) assert.equal(typeof value.deleted, 'boolean');
      return { id, present: value.deleted !== true };
    });
  }

  async function action() {
    page.once('dialog', (dialog) => dialog.accept());
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === `/${db}/_bulk_docs` && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: 'Delete all selected' }).click(),
    ]);
    assert.equal(response.status(), 201);
    const errors = (await response.json()).filter((row) => row.error);
    assert.deepEqual(
      errors.map((row) => [row.id, row.error]),
      conflict ? [['alpha', 'conflict']] : [],
    );
    const notices = ['Successfully deleted your docs'];
    if (conflict) notices.push('Failed to delete: alpha');
    for (const notice of notices) await page.getByText(notice, { exact: true }).first().waitFor();
    console.log(`${db} · HTTP ${response.status()} · ${notices.join(' / ')}`);
  }

  let report;
  let code = 'PASS';
  try {
    report = await stateprint.verify({ lookup, action, expect: { removed: ids } });
  } catch (error) {
    if (!conflict || !(error instanceof StateprintError) || error.code !== 'PARTIAL_REMOVAL') {
      throw error;
    }
    code = error.code;
    report = error.report;
  }
  assert.equal(code, conflict ? 'PARTIAL_REMOVAL' : 'PASS');
  const response = await client.get(`/${db}/_all_docs`);
  assert.equal(response.status(), 200);
  const remaining = (await response.json()).rows.map((row) => row.id);
  assert.deepEqual(remaining, conflict ? ['alpha'] : []);
  assert.deepEqual(report.remaining, remaining);
  console.log(`Stateprint · ${code} · Still present: ${JSON.stringify(remaining)}`);
  await page.close();
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

const host = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
assert.match(host, /^(unix|npipe):/, 'This example requires a local Docker daemon.');

const name = randomUUID();
const password = randomUUID();
const container = 'stateprint-' + randomUUID();

function removeContainer() {
  docker('rm', '--force', '--volumes', container);
}
process.once('exit', removeContainer);
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));
process.once('SIGHUP', () => process.exit(129));

execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--name',
    container,
    '--detach',
    '--publish',
    '127.0.0.1::5984',
    '--env',
    'COUCHDB_USER',
    '--env',
    'COUCHDB_PASSWORD',
    image,
  ],
  { encoding: 'utf8', env: { ...process.env, COUCHDB_USER: name, COUCHDB_PASSWORD: password } },
);

let browser;
try {
  const address = docker('port', container, '5984/tcp');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const baseURL = 'http://' + address;
  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL, locale: 'en-US' });
  context.setDefaultTimeout(10_000);
  const deadline = Date.now() + 30_000;
  while (
    !(await fetch(baseURL + '/_up', { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok
  ) {
    if (Date.now() > deadline) throw new Error('CouchDB did not start in 30 seconds.');
    await delay(200);
  }
  const login = await context.request.post('/_session', { form: { name, password } });
  assert.equal(login.status(), 200);
  await run(context, false);
  await run(context, true);
  await createDocuments(context.request);
} finally {
  try {
    await browser?.close();
  } finally {
    process.off('exit', removeContainer);
    removeContainer();
  }
}
