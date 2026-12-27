import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { stateprint, StateprintError } from 'stateprint';

const html = `
  <button>Delete both documents</button>
  <p role="status"></p>
  <script>
    const selection = fetch('/docs').then(res => res.json());
    document.querySelector('button').onclick = async () => {
      const response = await fetch('/delete', {
        method: 'POST',
        body: JSON.stringify(await selection),
      });
      if (response.ok) document.querySelector('p').textContent = 'Documents deleted';
    };
  </script>`;

function documents() {
  const revisions = new Map([
    ['alpha', 1],
    ['beta', 1],
  ]);
  const writes = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(html);
    }
    if (req.url === '/docs' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(Array.from(revisions, ([id, rev]) => ({ id, rev }))));
    }
    if (req.url.startsWith('/lookup?') && req.method === 'GET') {
      const ids = new URL(req.url, 'http://localhost').searchParams.getAll('id');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(ids.map((id) => ({ id, present: revisions.has(id) }))));
    }
    if (req.url === '/delete' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const results = JSON.parse(body).map(({ id, rev }) => {
        if (revisions.get(id) !== rev) return { id, error: 'conflict' };
        revisions.delete(id);
        return { id, ok: true };
      });
      writes.push(results);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(results));
    }
    res.writeHead(404).end();
  });
  return { server, revisions, writes };
}

test('bulk delete returns HTTP 201 and shows the same toast in all three cases', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [scenario, changed, code] of [
    ['both deleted', [], null],
    ['one stale revision', ['beta'], 'PARTIAL_REMOVAL'],
    ['two stale revisions', ['alpha', 'beta'], 'NOT_REMOVED'],
  ]) {
    await t.test(scenario, async (t) => {
      const { server, revisions, writes } = documents();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => server.close());
      const baseURL = 'http://127.0.0.1:' + server.address().port;
      const page = await browser.newPage({ baseURL });
      t.after(() => page.close());
      page.setDefaultTimeout(5000);
      const [selection] = await Promise.all([
        page.waitForResponse(baseURL + '/docs'),
        page.goto('/'),
      ]);
      await selection.finished();

      // Another client saves these documents after the browser fetched their revisions.
      for (const id of changed) revisions.set(id, 2);

      const result = stateprint.verify({
        name: 'Delete selected documents',
        async lookup(ids) {
          const query = new URLSearchParams(ids.map((id) => ['id', id]));
          const response = await page.request.get('/lookup?' + query);
          assert.equal(response.status(), 200);
          return response.json();
        },
        async action() {
          const [response] = await Promise.all([
            page.waitForResponse(baseURL + '/delete', { timeout: 10_000 }),
            page.getByRole('button', { name: 'Delete both documents' }).click(),
          ]);
          assert.equal(response.status(), 201);
          await page.getByText('Documents deleted', { exact: true }).waitFor();
        },
        expect: { removed: ['alpha', 'beta'] },
      });

      if (code) {
        await assert.rejects(result, (error) => {
          if (!(error instanceof StateprintError)) throw error;
          assert.equal(error.code, code);
          assert.deepEqual(error.report.remaining, changed);
          assert.deepEqual(error.report.removed, code === 'NOT_REMOVED' ? [] : ['alpha']);
          return true;
        });
      } else {
        assert.deepEqual((await result).removed, ['alpha', 'beta']);
      }
      assert.equal(writes.length, 1);
      assert.deepEqual(
        writes[0].filter((row) => row.error).map((row) => row.id),
        changed,
      );
    });
  }
});
