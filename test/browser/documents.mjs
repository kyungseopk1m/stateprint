import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { StateprintError } from 'stateprint';

const html = `
  <button id="create">Create both documents</button>
  <button id="delete">Delete both documents</button>
  <p role="status"></p>
  <script>
    const selection = fetch('/docs').then(res => res.json());
    for (const button of document.querySelectorAll('button')) {
      button.onclick = async () => {
        const docs = button.id === 'create' ? [{id: 'alpha'}, {id: 'beta'}] : await selection;
        const response = await fetch('/' + button.id, {
          method: 'POST',
          body: JSON.stringify(docs),
        });
        if (response.ok) {
          const toast = button.id === 'create' ? 'Documents created' : 'Documents deleted';
          document.querySelector('p').textContent = toast;
        }
      };
    }
  </script>`;

export async function openDocuments(
  t,
  browser,
  { ids = [], capacity = Infinity, cascade = false, replace = false },
) {
  const revisions = new Map(ids.map((id) => [id, 1]));
  const writes = [];
  const lookups = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(html);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/docs' && req.method === 'GET') {
      return res.end(JSON.stringify(Array.from(revisions, ([id, rev]) => ({ id, rev }))));
    }
    if (req.url.startsWith('/lookup?') && req.method === 'GET') {
      const keys = new URL(req.url, 'http://localhost').searchParams.getAll('id');
      lookups.push(keys);
      return res.end(JSON.stringify(keys.map((id) => ({ id, present: revisions.has(id) }))));
    }
    if (req.method === 'POST' && (req.url === '/create' || req.url === '/delete')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url === '/create' && replace) revisions.clear();
      const results = JSON.parse(body).map(({ id, rev }) => {
        if (req.url === '/create') {
          if (revisions.size >= capacity) return { id, error: 'quota' };
          revisions.set(id, 1);
        } else {
          if (revisions.get(id) !== rev) return { id, error: 'conflict' };
          revisions.delete(id);
        }
        return { id, ok: true };
      });
      if (req.url === '/delete' && cascade) revisions.clear();
      writes.push(results);
      res.writeHead(201);
      return res.end(JSON.stringify(results));
    }
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ baseURL });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const [selection] = await Promise.all([page.waitForResponse(baseURL + '/docs'), page.goto('/')]);
  await selection.finished();

  async function lookup(keys) {
    const query = new URLSearchParams(keys.map((id) => ['id', id]));
    const response = await page.request.get('/lookup?' + query);
    assert.equal(response.status(), 200);
    return response.json();
  }

  async function readAll() {
    const response = await page.request.get('/docs');
    assert.equal(response.status(), 200);
    return (await response.json()).map((doc) => doc.id);
  }

  async function click(operation) {
    const label = operation === 'create' ? 'Create both documents' : 'Delete both documents';
    const [response] = await Promise.all([
      page.waitForResponse(baseURL + '/' + operation, { timeout: 10_000 }),
      page.getByRole('button', { name: label }).click(),
    ]);
    assert.equal(response.status(), 201);
    const message = operation === 'create' ? 'Documents created' : 'Documents deleted';
    await page.getByText(message, { exact: true }).waitFor();
  }

  return { revisions, writes, lookups, lookup, readAll, click };
}

export async function expectReport(result, code) {
  if (!code) return result;
  try {
    await result;
  } catch (error) {
    if (!(error instanceof StateprintError)) throw error;
    assert.equal(error.code, code);
    return error.report;
  }
  assert.fail(`Expected ${code} but the check passed`);
}
