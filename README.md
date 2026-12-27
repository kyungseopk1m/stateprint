# Stateprint

Check which records a bulk delete actually removed in a Playwright test.

A server can return HTTP 201 for a batch even when one document has a revision
conflict. The app shows “Documents deleted” and your test passes. The next
time you open the list, one document is still there.

Stateprint reads the selected IDs before and after the click. If any survive,
the assertion tells you which ones.

## Example

Suppose your test has already selected `alpha` and `beta`. The test page has a
Playwright `baseURL`. The lookup endpoint returns a row for each requested ID,
including absent documents (for example, `{ "id": "alpha", "present": false }`).

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Delete selected documents',
  async lookup(ids) {
    const query = new URLSearchParams(ids.map(id => ['id', id]));
    const response = await page.request.get('/lookup?' + query);
    if (!response.ok()) throw new Error(`Lookup failed (${response.status()})`);
    return response.json();
  },
  async action() {
    await page.getByRole('button', { name: 'Delete both documents' }).click();
    await page.getByText('Documents deleted', { exact: true }).waitFor();
  },
  expect: { removed: ['alpha', 'beta'] },
});
```

If the server kept `beta`, the test fails with this message.

```text
StateprintError: Delete selected documents
Expected 2 deletions, observed 1.
Still present: ["beta"]
Removed: ["alpha"]
```

## What gets checked

- Every selected ID must exist before the action. An explicit `present: false`
  skips the action and raises `MISSING_BEFORE`.
- The action runs once. Wait for the app's completion signal inside it.
- One fresh read must show all selected IDs gone at the same time. If some
  remain, the error code is `PARTIAL_REMOVAL`. If all remain, it's `NOT_REMOVED`.

On success, `verify` returns `{ name, removed, remaining, attempts }`.
A `StateprintError` carries the same fields in `error.report`, along with
`error.code` and `error.missingBefore`. Attempts count reads after the action.
Errors from either callback pass through unchanged.

For eventually consistent reads, set `timeoutMs` to retry a mismatch. The
default is one read after the action. `intervalMs` defaults to 100. Set request
timeouts in the callbacks themselves. Stateprint won't cancel a pending request.

Use a fresh query. A missing row, a duplicate, an unexpected ID, or an invalid
`present` flag causes a `TypeError`. If your API returns a complete list of
IDs, you can use `readAll: () => fetchAllIds()` instead of `lookup`. A partial
page, a stale cache, or an error converted to an empty list can make a
`readAll` check pass incorrectly. IDs must be
unique nonblank strings or safe integers. The number `1` and the string `"1"`
are distinct. Changes to unselected records are ignored.

## Reproducing a partial delete in CouchDB

In a test database on CouchDB 3.5.4, select two documents in Fauxton 1.3.9.
Update one through the API, then click **Delete all selected** in the original
tab without refreshing it.

In our runs the request returned HTTP 201. Fauxton showed “Successfully deleted
your docs” alongside a failure notice. Stateprint listed the edited document
under `remaining`. Reloading the page confirmed it was still there.

When we updated both documents before the click, both survived. When we
updated neither, both disappeared.

## Run locally

Use Node.js 22 or later. TypeScript projects need TypeScript 5.4 or later.
The package is private and hasn't been published to npm.

```sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

The [browser test](test/browser/bulk-delete.test.mjs) starts a local HTTP server
and runs the same click with zero, one, and two conflicting revisions.
To try it in another project, run `npm pack` here and install the resulting
`.tgz` file there with `npm install -D /path/to/stateprint-0.1.0.tgz`.
