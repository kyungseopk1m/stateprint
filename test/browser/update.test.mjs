import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { StateprintError, stateprint } from 'stateprint';

function editor(profile) {
  return `
    <label>Name <input name="name" value="${profile.name}"></label>
    <label>City <input name="city" value="${profile.city}"></label>
    <button>Save</button>
    <p role="status"></p>
    <script>
      document.querySelector('button').onclick = async () => {
        const full = location.search === '?full';
        const edits = {};
        for (const input of document.querySelectorAll('input')) {
          if (full || input.value !== input.defaultValue) edits[input.name] = input.value;
        }
        const response = await fetch('/profile', {
          method: full ? 'PUT' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(edits),
        });
        await response.json();
        if (response.ok) document.querySelector('p').textContent = 'Profile saved';
      };
    </script>`;
}

async function openProfile(t, browser, outcome = 'save') {
  const profile = { name: 'Lee', city: 'London' };
  const writes = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/' || req.url === '/?full') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(editor(profile));
    }
    if (req.url !== '/profile') return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify(profile));

    let body = '';
    for await (const chunk of req) body += chunk;
    const edits = JSON.parse(body);
    writes.push(edits);
    if (outcome === 'reject') return res.end(JSON.stringify({ error: 'Invalid profile' }));
    Object.assign(profile, outcome === 'name only' ? { name: edits.name } : edits);
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ baseURL });
  context.setDefaultTimeout(5000);
  t.after(() => context.close());

  async function tab(path = '/') {
    const page = await context.newPage();
    await page.goto(path);
    return page;
  }

  async function save(page) {
    const [response] = await Promise.all([
      page.waitForResponse(baseURL + '/profile', { timeout: 10_000 }),
      page.getByRole('button', { name: 'Save' }).click(),
    ]);
    assert.equal(response.status(), 200);
    await page.getByText('Profile saved', { exact: true }).waitFor();
    assert.deepEqual(
      await response.json(),
      outcome === 'reject' ? { error: 'Invalid profile' } : { ok: true },
    );
  }

  async function read() {
    const response = await context.request.get('/profile');
    assert.equal(response.status(), 200);
    return response.json();
  }

  return { tab, save, read, writes };
}

test('profile updates that return HTTP 200 and show a success message', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const full of [false, true]) {
    const scenario = full ? 'a stale form overwrites the city' : 'a patch preserves the new city';
    await t.test(scenario, async (t) => {
      const { tab, save, read, writes } = await openProfile(t, browser);
      const [first, second] = await Promise.all([tab(), tab(full ? '/?full' : '/')]);
      await first.getByLabel('City').fill('Paris');
      await save(first);
      assert.equal((await read()).city, 'Paris');
      assert.equal(await second.getByLabel('City').inputValue(), 'London');

      await second.getByLabel('Name').fill('Sam');
      const result = stateprint.verify({
        read,
        action: () => save(second),
        expect: { saved: { name: 'Sam' }, unchanged: ['city'] },
      });
      if (full) {
        await assert.rejects(result, (error) => {
          if (!(error instanceof StateprintError)) throw error;
          assert.equal(error.code, 'UNEXPECTED_CHANGE');
          assert.deepEqual(error.report.changed, ['city']);
          assert.deepEqual(error.report.matched, ['name']);
          return true;
        });
      } else {
        assert.deepEqual((await result).changed, []);
      }
      assert.deepEqual(writes, [
        { city: 'Paris' },
        full ? { name: 'Sam', city: 'London' } : { name: 'Sam' },
      ]);
      assert.deepEqual(await read(), { name: 'Sam', city: full ? 'London' : 'Paris' });
    });
  }

  for (const [outcome, code, mismatched] of [
    ['name only', 'PARTIAL_SAVE', ['city']],
    ['reject', 'NOT_SAVED', ['name', 'city']],
  ]) {
    const scenario = outcome === 'reject' ? 'an error in the response body' : 'an omitted field';
    await t.test(scenario, async (t) => {
      const { tab, save, read, writes } = await openProfile(t, browser, outcome);
      const page = await tab();
      const saved = { name: 'Sam', city: 'Paris' };
      await page.getByLabel('Name').fill(saved.name);
      await page.getByLabel('City').fill(saved.city);
      await assert.rejects(
        stateprint.verify({ read, action: () => save(page), expect: { saved } }),
        (error) => {
          if (!(error instanceof StateprintError)) throw error;
          assert.equal(error.code, code);
          assert.deepEqual(error.report.mismatched, mismatched);
          return true;
        },
      );
      assert.deepEqual(writes, [saved]);
      assert.deepEqual(await read(), {
        name: outcome === 'reject' ? 'Lee' : 'Sam',
        city: 'London',
      });
    });
  }
});
