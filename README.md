# <img src="https://raw.githubusercontent.com/kyungseopk1m/stateprint/main/docs/logo.svg" width="32" height="32" alt=""> Stateprint

Catch silent overwrites and partial deletes in Playwright tests.
Written in TypeScript, with no runtime dependencies.

Two tabs open the same profile. One saves a new city. The other renames Lee
to Sam and sends an old copy of the form. A test that checks the new name
passes. Stateprint checks the other fields too when you set `unchanged: '*'`.

![The name matches, but Stateprint flags the city changing from Paris to London](https://raw.githubusercontent.com/kyungseopk1m/stateprint/main/docs/playground.png)

## Install

```sh
npm install --save-dev stateprint
```

Use Node.js 22 or later. TypeScript projects need TypeScript 5.4 or later.
Start with [a save](#check-a-save) or [a bulk delete](#check-a-bulk-delete).
See [what's new on main](#collection-checks-on-main) for work since the latest release.

## Try the demo

```sh
git clone https://github.com/kyungseopk1m/stateprint.git
cd stateprint
npm ci
npm run demo
```

Open the printed file URL. The [playground](https://github.com/kyungseopk1m/stateprint/tree/main/examples/playground) runs the
package against an in-memory profile. No browser download, server, or Docker
setup is needed.

1. Turn off **Check other fields**. The test passes despite the overwrite.
2. Turn it back on. Stateprint identifies `city` as the field that changed.
3. Choose **Name only** to see the fix, or **Lost write** to simulate a save
   that never took effect.

For a real backend, [reproduce a partial delete in CouchDB](#reproduce-a-partial-delete-in-couchdb).

## Check a save

This example uses Playwright's `page` with a configured `baseURL`. The profile
editor is open and the display name has already been edited. The profile
endpoint returns a flat record with no automatically updated timestamps.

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
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});
```

If the save overwrites the city, the test fails.

```text
StateprintError: Rename profile
Expected to stay unchanged: ["city"]
Matched: ["name"]
```

### Which fields should stay the same?

- `unchanged: '*'` checks every other field returned by `read()`. It catches
  values that changed, appeared or disappeared. Return a flat object and
  leave out fields that change on every save, such as `updatedAt`. Only the
  keys your reader returns are checked. For example, returning just
  `{ name, city }` means a change to `email` will go undetected.
- `unchanged: ['city']` protects just the fields you name. Use this if the
  response includes unrelated fields or nested data.
- Omit `unchanged` to check only `saved`. A saved field that already matched
  still has to keep its value.

Use a fresh read of the same record each time. The baseline is the server
value just before the action. Isolate your test data because other writers
can also change a field during the check.

Put at least one field in `saved`. Use strings, finite numbers, booleans, or
`null`. For optional values, use `nickname: row.nickname ?? null` if absence
means null in your API. An omitted key and a key containing `undefined`
are different. The latter is invalid even with `'*'`. Every explicitly named
field must exist on each read.

The report lists field names in `matched`, `mismatched`, `alreadyMatched`
and `changed`. Stateprint keeps field values out of the report.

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

## Collection checks on main

**Unreleased.** The following two checks are available in the repository.
They are not in `stateprint@0.1.0`. To try them locally, run `npm ci` and
`npm pack` in a checkout, then install the resulting archive in your test project.

### Check a batch import

A batch can return HTTP 201 even when the server rejects one document.
Use keys known before the click, such as unique slugs. This example uses a
test endpoint that returns the complete list of IDs.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Import documents',
  async readAll(): Promise<string[]> {
    const response = await page.request.get('/document-ids');
    if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
    return response.json();
  },
  async action() {
    await page.getByRole('button', { name: 'Import documents' }).click();
    await page.getByText('Import complete', { exact: true }).waitFor();
  },
  expect: { created: ['alpha', 'beta'] },
});
```

```text
StateprintError: Import documents
Expected 2 creations, observed 1.
Still missing: ["beta"]
Created: ["alpha"]
```

Match the server's ID types exactly. If `readAll()` returns `[1]` and you ask
for `'1'`, the string key is absent and Stateprint will run the action.

If any key already exists, Stateprint skips the action. A successful check
requires every key to appear in the same read. For large collections, use
`lookup(ids)` with explicit presence results as in the deletion example.
A creation check verifies presence only. Use isolated data so another writer
cannot create the same key during the test.

### Catch a delete that went too far

Deleting both selected rows can still be wrong if a third row disappears.
Add `retained` to the [bulk delete](#check-a-bulk-delete) expectation.

```ts
const expect = { removed: ['alpha', 'beta'], retained: ['gamma'] };
```

To opt out, omit `retained`. An empty list or explicit `undefined` is invalid.
Both readers support explicit protection. A lookup receives the deletion
targets followed by the protected IDs. Both groups must exist before the
action. With a complete `readAll()` snapshot, `retained: '*'` protects all
other IDs present before the action. New IDs are ignored. The check compares
membership only. A replacement under the same ID can go undetected.

| Code | What happened |
| --- | --- |
| `ALREADY_PRESENT` | Creation skipped. See `report.alreadyPresent`. |
| `NOT_CREATED` | All requested IDs are missing. |
| `PARTIAL_CREATION` | Some IDs appeared. See `report.created` and `report.missing`. |
| `UNEXPECTED_REMOVAL` | Protected IDs disappeared. See `report.unexpectedlyRemoved` and check `report.remaining` for partial failure. |

When handling a `StateprintError` in TypeScript, check `'created' in error.report`
before assuming that a non-deletion report describes an update.

## Reproduce a partial delete in CouchDB

The [example](https://github.com/kyungseopk1m/stateprint/blob/main/examples/couchdb.mjs) starts a disposable CouchDB 3.5.4 container
and opens Fauxton 1.3.9 in Chromium. It deletes two documents, then repeats
the test in a fresh database with one edit between selection and deletion.
Start Docker and run these commands from the cloned repository.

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
On main it also runs two imports against a CouchDB validation rule. Both
return HTTP 201. One omits a required title and produces `PARTIAL_CREATION`.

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
Field names, record IDs and labels can appear in failure messages.
Keep sensitive data out of them.
Errors from your callbacks propagate unchanged.

In TypeScript, narrow the report with `'changed' in error.report` for an
update or `'remaining' in error.report` for a deletion after checking
`error instanceof StateprintError`.

| Code | What happened |
| --- | --- |
| `ALREADY_MATCHED` | All requested values were already set. Action skipped. |
| `MISSING_BEFORE` | A deletion target or an explicitly protected ID was already absent. Action skipped. See `error.missingBefore`. |
| `NOT_SAVED` | None of the requested changes took effect. |
| `PARTIAL_SAVE` | Some changes took effect and at least one expected value is missing. |
| `UNEXPECTED_CHANGE` | A protected field changed. Check `report.mismatched` for other failures. |
| `NOT_REMOVED` | All selected records remain. |
| `PARTIAL_REMOVAL` | Some selected records remain. |

## Run the tests

From the repository root, run the following commands.

```sh
npm ci
npm test
npx playwright install chromium --only-shell
npm run test:browser
```

`npm test` includes type checks and installs the packed archive in a temporary
project to exercise both CommonJS and ESM. The [browser tests](https://github.com/kyungseopk1m/stateprint/tree/main/test/browser)
use local HTTP servers or the offline demo file. They do not need Docker.

## Contributing

See [CONTRIBUTING.md](https://github.com/kyungseopk1m/stateprint/blob/main/CONTRIBUTING.md)
for local checks and how to reproduce a wrong result.
Follow the [security policy](https://github.com/kyungseopk1m/stateprint/security/policy)
for sensitive reports.

## License

[MIT](https://github.com/kyungseopk1m/stateprint/blob/main/LICENSE)
