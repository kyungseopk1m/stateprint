import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { capture, replay } from '../../dist/record.js';

async function editor(t, mode, { conflictAt, fixedResponse } = {}) {
  let row = { title: 'Draft', notes: 'One\nTwo' };
  let writes = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<form method="post" enctype="${mode}">
        <input data-testid="heading" data-name="acc-title" name="title" value="${row.title}">
        <textarea name="notes">${row.notes}</textarea>
        <button>Save</button></form>`);
    }
    writes++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = new Response(Buffer.concat(chunks), { headers: req.headers });
    if (mode === 'json') {
      if (writes === conflictAt) return res.writeHead(412).end();
      row = fixedResponse ?? (await body.json());
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(row));
    }
    const fields = await body.formData();
    row = { title: fields.get('title'), notes: fields.get('notes') };
    res.writeHead(303, { Location: '/' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const edit = async (page) => {
    await page.getByTestId('heading').fill('Final');
    await page.locator('textarea').fill('Three\nFour');
    await page.getByRole('button', { name: 'Save' }).click();
  };
  return { context, url, edit, read: () => row, writes: () => writes };
}

for (const type of ['multipart/form-data', 'application/x-www-form-urlencoded']) {
  test('matches multiline fields across capture and replay in ' + type, async (t) => {
    const { context, url, edit, read } = await editor(t, type);
    const { recording } = await capture(context, url, edit, undefined, read);
    assert.equal(recording.fields[0].css, 'input[name="title"]');
    assert.deepEqual(recording.keys, ['title', 'notes']);
    await replay(context, recording, 'serial:first', undefined, read);
    assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
  });
}

test('rejects duplicate multipart keys and file uploads', async (t) => {
  for (const extra of [
    '<input type="hidden" name="title" value="other">',
    '<input type="file" name="upload">',
  ]) {
    const { context, url, edit } = await editor(t, 'multipart/form-data');
    await assert.rejects(
      capture(context, url, edit, async (page) => {
        await page
          .locator('form')
          .evaluate((form, html) => form.insertAdjacentHTML('beforeend', html), extra);
        if (await page.locator('[type=file]').count())
          await page.locator('[type=file]').setInputFiles({
            name: 'a.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('example'),
          });
      }),
      /unique successful/,
    );
  }
});

async function streamed(page) {
  await page.locator('form').evaluate((form) => {
    form.onsubmit = async (event) => {
      event.preventDefault();
      const request = new Request('/', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      await fetch(request.clone());
    };
  });
}

test('requires independent storage checks when matching a streamed save response', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'json');
  const { recording } = await capture(context, url, edit, streamed, read);
  assert.equal(recording.matchedBy, 'response');
  await assert.rejects(replay(context, recording, 'serial:first', streamed), /read helper/);
  assert.equal(writes(), 1);
  await replay(context, recording, 'serial:first', streamed, read);
  await assert.rejects(replay(context, recording, 'stale:first', streamed, read), /OVERWRITTEN/);
});

test('does not trust a streamed save response alone', async (t) => {
  const { context, url, edit, read } = await editor(t, 'json');
  const original = read();
  await assert.rejects(
    capture(context, url, edit, streamed, () => original),
    /disagree/,
  );
});

test('explains how to check a streamed save without exposing the values', async (t) => {
  const { context, url, edit } = await editor(t, 'json');
  await assert.rejects(capture(context, url, edit, streamed), (error) => {
    assert.match(error.message, /JSON request body unavailable.*read helper/);
    assert.doesNotMatch(error.message, /Final|Draft|One|Three/);
    return true;
  });
});

test('recognizes a conflict on an already identified streamed endpoint', async (t) => {
  const { context, url, edit, read } = await editor(t, 'json', { conflictAt: 3 });
  const { recording } = await capture(context, url, edit, streamed, read);
  await assert.rejects(replay(context, recording, 'stale:first', streamed, read), {
    status: 412,
    phase: 'second-save',
  });
});

for (const body of [undefined, '{}']) {
  test(
    'ignores a matching response to an ' + (body ? 'observable mismatch' : 'empty request'),
    async (t) => {
      const { context, url, edit, read } = await editor(t, 'json', {
        fixedResponse: { title: 'Final', notes: 'Three\nFour' },
      });
      const open = (page) =>
        page.locator('form').evaluate((form, data) => {
          form.onsubmit = (event) => {
            event.preventDefault();
            fetch('/', {
              method: 'POST',
              body: data,
              headers: { 'content-type': 'application/json' },
            });
          };
        }, body);
      await assert.rejects(capture(context, url, edit, open, read), /unique successful/);
    },
  );
}

test('reuses unique data-name selectors when the editor has no native field names', async (t) => {
  const { context, url, read } = await editor(t, 'json');
  const open = (page) =>
    page.locator('form').evaluate((form) => {
      const fields = [...form.querySelectorAll('input,textarea')];
      for (const field of fields) {
        field.dataset.name = field.name;
        field.removeAttribute('name');
        field.removeAttribute('data-testid');
      }
      form.onsubmit = (event) => {
        event.preventDefault();
        const row = Object.fromEntries(fields.map((f) => [f.dataset.name, f.value]));
        fetch('/', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(row),
        });
      };
    });
  const edit = async (page) => {
    await page.locator('input').fill('Final');
    await page.locator('textarea').fill('New notes');
    await page.getByRole('button').click();
  };
  const { recording } = await capture(context, url, edit, open, read);
  assert.deepEqual(
    recording.fields.map((field) => field.css),
    ['input[data-name="title"]', 'textarea[data-name="notes"]'],
  );
  await assert.rejects(replay(context, recording, 'stale:first', open, read), /OVERWRITTEN/);
});
