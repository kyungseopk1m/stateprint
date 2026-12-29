# Stateprint examples

Use Node.js 22 or later. The first example runs in your project. The rest
use a local checkout of [Stateprint](../README.md).

## Try a delete without a browser

Already using Playwright Test? Copy [delete.spec.mjs](./playwright/delete.spec.mjs)
into your test directory. Use Node 22.13+ or 24+ with `node:sqlite` enabled.
The example imports `playwright/test`. If your project only exposes
`@playwright/test`, use that import instead.

```sh
npm install -D stateprint
npx playwright test delete.spec.mjs
```

The spec itself needs no browser or server. Your project's file patterns,
setup and configured projects still apply. Both tests should pass in each
project that runs the spec. Each creates an in-memory SQLite database and deletes
`alpha` and `beta`. With `ON DELETE SET NULL`, the child document `gamma`
survives. With `ON DELETE CASCADE`, it disappears too. The second test
checks the error code and the lost ID. To see the failure in your own
reporter, replace the entire `if (cascade) ... else ...` block with
`await check();`.

For your own test, keep the `verify` call and substitute your ID reader,
delete action and selection. If either function needs a receiver, wrap
it in a callback such as `() => editor.deleteSelected()`.

## Two tabs, one lost edit

Run [the Playwright tests](./playwright/save.spec.mjs) against a local profile
editor. The example starts its own HTTP server on a random loopback port.
You don't need an app, an account or a database.

```sh
git clone https://github.com/kyungseopk1m/stateprint.git
cd stateprint
npm ci
npx playwright install chromium --only-shell
npm run demo:playwright
```

One tab changes the city from London to Paris. The other still shows London.
It saves the name Sam and displays **Profile saved**. All four tests in `save.spec.mjs` should
pass. The first three reproduce the overwrite and the last one checks the fix.

1. The toast appears and the name is correct, even though Paris is gone.
2. A plain Playwright comparison against the previous record also catches the overwrite.
3. Stateprint reports `UNEXPECTED_CHANGE` and names `city`. The report omits the field values.
4. Sending only the edited name leaves Paris intact.

The [concurrent edit example](./playwright/concurrent.spec.mjs) adds twelve
checks. It runs both orders with fresh and stale tabs for a partial PATCH,
a full PUT and two separate PATCH requests that submit both fields.
The complete run should end with `18 passed` including the two SQLite tests,
or `16 passed` and two skips if SQLite is unavailable.

The third test in `save.spec.mjs` catches the expected error and prints it.

```text
Expected failure (UNEXPECTED_CHANGE)
StateprintError: Save changes
Expected to stay unchanged: ["city"]
Matched: ["name"]
```

Playwright can also retry just the read with [`expect.poll`](https://playwright.dev/docs/test-assertions#expectpoll).
For a single value, that's often enough. Stateprint combines the before
and after checks with read retries, distinguishes partial writes from
complete failures and keeps field values out of its reports.

## Offline playground

```sh
git clone https://github.com/kyungseopk1m/stateprint.git
cd stateprint
npm ci
npm run demo
```

Open the printed file URL. The [playground](./playground) runs the
package against an in-memory profile. No browser download, server, or Docker
setup is needed.

1. Turn off **Check other fields**. The test passes despite the overwrite.
2. Turn it back on. Stateprint identifies `city` as the field that changed.
3. Choose **Name only** to see the fix, or **Lost write** to simulate a save
   that never took effect.

## Catch a lost row in SQLite

A product import adds IDs 2 and 3. When the new product uses the same SKU
as product 1, SQLite's [INSERT OR REPLACE](https://www.sqlite.org/lang_conflict.html)
removes the older row. Both new IDs exist, so checking `created` alone passes.

Run the [example](./sqlite.mjs) from the repository root with
[node:sqlite](https://nodejs.org/api/sqlite.html) enabled (Node.js 22.13+ or 24+).
Each run uses a fresh in-memory database.

```sh
npm ci
npm run build
node examples/sqlite.mjs
```

```text
New SKUs, with retained · PASS · IDs [1,2,3]
Reused SKU, created only · PASS · IDs [2,3]
Reused SKU, with retained · UNEXPECTED_REMOVAL · IDs [2,3]
Archive, filtered list · PASS · Stored IDs [1,2]
Archive, ID lookup · NOT_REMOVED · Stored IDs [1,2]
Delete, ID lookup · PASS · Stored IDs [2]
```

The two runs with a reused SKU execute the same SQL. Adding `retained: '*'` to the
expectation makes the test fail when ID 1 disappears. It does not undo
the import.

### Archived or deleted?

The last three runs of `node examples/sqlite.mjs` check a permanent deletion.
Archiving hides document 1 from both the list and its count.
The filtered check passes even though the
row is still in the database. An ID lookup that includes archived documents
catches the mistake and passes when the row is actually deleted.

## Reproduce a partial delete in CouchDB

The [example](./couchdb.mjs) starts a disposable CouchDB 3.5.4 container
and opens Fauxton 1.3.9 in Chromium. It deletes two documents, then repeats
the test in a fresh database with one edit between selection and deletion.
Start Docker and run these commands from the cloned repository.

```sh
npm ci
npx playwright install chromium --only-shell
npm run demo:couchdb
```

Both deletions return HTTP 201. In the second run Fauxton displays both a
success message and a failure notice.

```text
fresh · HTTP 201 · Successfully deleted your docs
Stateprint · PASS · Still present: []
stale · HTTP 201 · Successfully deleted your docs / Failed to delete: alpha
Stateprint · PARTIAL_REMOVAL · Still present: ["alpha"]
Import · HTTP 201 · PASS
Import · HTTP 201 · PARTIAL_CREATION · Still missing: ["four"]
```

The example checks the result against a full database read and removes the
container on exit. It never connects to an existing CouchDB instance.
It also runs two imports against a CouchDB validation rule. Both
return HTTP 201. One omits a required title and produces `PARTIAL_CREATION`.
