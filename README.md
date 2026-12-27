# Stateprint

Check what a save or delete actually changed in a Playwright test.

Two tabs open the same profile. In one tab you change the city. In the other
you edit the display name and click **Save**. The app says “Saved” and the new
name looks right. The city just reverted.

Stateprint reads the record before the click and again after the app finishes.
You tell it which fields should change and which ones should stay put.

[Run the CouchDB example](#reproduce-a-partial-delete-in-couchdb) or
[try the package locally](#run-locally). Stateprint has no runtime dependencies.

## Check a save

This example uses Playwright's `page` with a configured `baseURL`. The profile
editor is open and the display name has already been edited.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Rename profile',
  async read() {
    const response = await page.request.get('/api/profile');
    if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
    const profile: { name: string; city: string } = await response.json();
    return profile;
  },
  async action() {
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
  },
  expect: { saved: { name: 'Sam' }, unchanged: ['city'] },
});
```

If the save overwrites the city, the test fails.

```text
StateprintError: Rename profile
Expected to stay unchanged: ["city"]
Matched: ["name"]
```

Use a fresh server read for the same record each time. The baseline for
`unchanged` is the value on the server just before the action. The form may
already be stale. Other writers can also change a field during the check,
so isolate your test data.

- Put at least one field in `saved`. Use strings, finite numbers, booleans,
  or `null`. Project nested data to simple fields in `read`. For optional values,
  use `nickname: row.nickname ?? null` if absence means null in your API.
- A field cannot be both saved and unchanged. Missing fields invalidate the
  check. Unlisted fields such as `updatedAt` are ignored.
- The report lists field names in `matched`, `mismatched`, `alreadyMatched`
  and `changed`. A saved field that already matched is protected too. If it
  regresses, it appears in both `changed` and `mismatched`. Stateprint keeps
  field values out of the report.

## Check a bulk delete

A batch can return HTTP 201 even when one item failed. Supply a lookup that
returns one row per requested ID, including explicit absences such as
`{ id: 'alpha', present: false }`.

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

```text
StateprintError: Delete selected documents
Expected 2 deletions, observed 1.
Still present: ["beta"]
Removed: ["alpha"]
```

IDs must be unique, nonblank strings or safe integers. `1` and `"1"` are distinct.
Missing rows, unexpected IDs, duplicates and invalid `present` flags raise a
`TypeError`. The report lists the selected IDs in `removed` and `remaining`.

If you can fetch **every** ID, use `readAll: () => fetchAllIds()` in place of
`lookup`. A record can disappear from page one without being deleted. Never
treat an incomplete page or a failed request as an empty collection.

## Reproduce a partial delete in CouchDB

The [example](examples/couchdb.mjs) starts a disposable CouchDB 3.5.4 container
and opens Fauxton 1.3.9 in Chromium. It deletes two documents, then repeats
the test in a fresh database with one edit between selection and deletion.
You'll need a local Docker daemon and Node.js 22 or later.

```sh
npm ci
npx playwright install chromium --only-shell
npm run demo:couchdb
```

Both requests return HTTP 201. In the second run Fauxton displays both a
success message and a failure notice.

```text
fresh · HTTP 201 · Successfully deleted your docs
Stateprint · PASS · Still present: []
stale · HTTP 201 · Successfully deleted your docs / Failed to delete: alpha
Stateprint · PARTIAL_REMOVAL · Still present: ["alpha"]
```

The example checks the result against a full database read and removes the
container on exit. It never connects to an existing CouchDB instance.

## Timing and failures

The action runs once after the preconditions pass. Wait for your app's
completion signal inside `action`. Stateprint checks the result with one
fresh read. If writes take time to become visible, set `timeoutMs` to retry
a mismatch. `intervalMs` defaults to 100. Each retry checks the entire
snapshot. Set request timeouts in your callbacks. Stateprint won't cancel
a pending request.

If a write can be rolled back, set `confirmAfterMs` to make one extra read
after the first match. For example, `timeoutMs: 2000, confirmAfterMs: 500`
retries mismatches for up to two seconds, then checks again half a second
after a match. A failed confirmation ends the check immediately. The report
includes `firstMatchAttempt` and describes the final read. Changes between or
after those reads can go undetected.

`verify` returns a report with `name` and `attempts` (reads after the action).
On a mismatch it throws a `StateprintError` with a `report` and a `code`.
Use synthetic IDs and labels since they appear in failure messages.
Errors from your callbacks propagate unchanged.

In TypeScript, narrow the report with `'changed' in error.report` for an
update or `'remaining' in error.report` for a deletion after checking
`error instanceof StateprintError`.

| Code | What happened |
| --- | --- |
| `ALREADY_MATCHED` | All requested values were already set. Action skipped. |
| `MISSING_BEFORE` | At least one target was already absent. Action skipped. See `error.missingBefore`. |
| `NOT_SAVED` | None of the requested changes took effect. |
| `PARTIAL_SAVE` | Some changes took effect and at least one expected value is missing. |
| `UNEXPECTED_CHANGE` | A protected field changed. Check `report.mismatched` for other failures. |
| `NOT_REMOVED` | All selected records remain. |
| `PARTIAL_REMOVAL` | Some selected records remain. |

## Run locally

Use Node.js 22 or later. TypeScript projects need TypeScript 5.4 or later.
The package is private and hasn't been published to npm.

```sh
npm ci
npm test
npx playwright install chromium --only-shell
npm run test:browser
```

`npm test` includes type checks and installs the packed archive in a temporary
project to exercise both CommonJS and ESM. The [browser tests](test/browser)
run against local HTTP servers and do not need Docker.

To try Stateprint in another project, run `npm pack` here and install the
archive there with `npm install -D /path/to/stateprint-0.1.0.tgz`.
