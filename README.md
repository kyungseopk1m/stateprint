<p align="center">
  <img src="https://raw.githubusercontent.com/kyungseopk1m/stateprint/main/docs/logo.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Stateprint</h1>

Catch a save that overwrites another field, an import that loses rows,
or a delete that only partly succeeds. Stateprint checks the data before
and after one action in your Playwright test.

In a local WordPress test, saving the title from an older tab reverted
the body. Saving in the opposite order kept both edits. Stateprint
generated one regression for the failing order.
[See the requests, database checks and examples from real editors](https://github.com/kyungseopk1m/stateprint/blob/main/docs/field-notes.md).

## Installation

```sh
npm install -D stateprint
```

Requires Node.js 22 or later. The assertion library includes TypeScript types and has no runtime dependencies.
For a single value, Playwright's `expect.poll` is often enough. Use Stateprint
when you also need to check what a write left untouched.

Already using 0.4.0? [Review the recorder changes in 0.5.0](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#upgrading-from-040-to-050).

## Try a lost update locally

Use Stateprint 0.5.0 or later with Playwright 1.38 or later.
If you already use `@playwright/test`, the demo can use that installation.
For a new project, run

```sh
npm install -D stateprint playwright
npx playwright install chromium
npx stateprint demo
```

Both tabs show “Saved”, but saving the city from an older tab undoes a name change.
The demo checks the stored profile through an API and generates two Playwright tests.
It runs them again after the editor switches to sending only changed fields.
The app uses synthetic data and removes the temporary tests when it finishes.
[Setup and expected output](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#try-the-demo)

## Check a compound save (experimental)

When a single click renames an album and moves it, one change can stick
while the other fails. [Check both changes in
storage](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#check-a-compound-save-once)
with a driver that identifies the record, requests and expected fields.

```sh
npx stateprint record http://localhost:3000/albums/3 --run --driver album.mjs --check-save --json
```

The command edits a disposable local record once. It reports which
changes persisted, even if both requests returned HTTP 200.
[See examples from Piwigo, Matomo and WordPress](https://github.com/kyungseopk1m/stateprint/blob/main/docs/field-notes.md#one-click-two-requests).

## Record a local edit (experimental)

[Record one save](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md) to try both edit orders and keep a
regression for a lost update. Use only disposable local data. The recorder
makes repeated writes and the generated test contains the field values.
Use a [read-only API helper](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#cross-check-a-saved-record)
to check for stale browser data. Playwright's HTML report can show field
values, so use the [replay summary](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#share-a-replay-result)
to share results.

[Reuse an existing opener or read helper](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#edit-by-hand-with-existing-helpers)
while you edit by hand. The recorder rechecks each result after both editing tabs
close. If the final read disagrees, it stops before writing a regression.
If one click sends several writes, [draft a verification helper](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#draft-a-verification-helper)
from one save. Add checks for the record and side effects, then
[resume without repeating the edit](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#resume-after-one-demonstration).

If the editor sends requests before you click Save, Stateprint 0.6.0 can
[inspect background activity](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#inspect-background-requests-before-editing)
without calling your edit helper. It suggests a rule only for a recognized
WordPress post lock. You decide which requests to exclude.
You can also [check for rotating hidden IDs](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#check-hidden-ids-before-saving)
before recording an edit that replay might block.

If your app returns HTTP 200 when it refuses an edit, [check the rejection
against storage](https://github.com/kyungseopk1m/stateprint/blob/main/docs/record.md#identify-a-rejected-save-with-http-200).

With Playwright and Chromium installed, use your local editor URL and test directory.
Change two populated text fields, save once and follow the terminal prompts.

```sh
npx stateprint record http://localhost:3000/profiles/42 --run --write tests/lost.spec.ts
```

## Generate a two-tab check (experimental)

Can an old editor undo a newer save? Start with a Playwright test that
edits two fields on the same record. Preview four checks for that pair.

```sh
npm install -D typescript5@npm:typescript@5.9.3
npx stateprint generate tests/profile.spec.ts --title "edit profile"
```

Skip the compiler install if your project already uses TypeScript 5.9.
Add `--write` to create `tests/profile.stateprint.spec.ts`. The CLI reads
the source without running it. Review the output before Playwright discovers
it. Each check needs a fresh disposable record and an editor that opens
directly at the same URL. Later assertions and cleanup are omitted by default.
Keep the original test.

On `main` (unreleased), [reuse an API assertion](https://github.com/kyungseopk1m/stateprint/blob/main/docs/generate.md#verify-storage-with-a-read-helper)
with `generate --infer-read` to check stored values when the editor can
show cached data. If background work can undo a save, [set the confirmation
delay](https://github.com/kyungseopk1m/stateprint/blob/main/docs/explore.md#storage-timing)
to cover that work.

[Supported patterns, cleanup and interpreting failures](https://github.com/kyungseopk1m/stateprint/blob/main/docs/generate.md)

Looking for a test to start with? The [experimental Playwright reporter](https://github.com/kyungseopk1m/stateprint/blob/main/docs/reporter.md)
lists candidate edits inside helpers during a normal test run.

[`stateprint explore`](https://github.com/kyungseopk1m/stateprint/blob/main/docs/explore.md)
can run a trusted edit against disposable data, try each field pair in both
save orders and keep a regression for an observed overwrite. Preview is the
default. The CLI can [reuse a page object and its save method](https://github.com/kyungseopk1m/stateprint/blob/main/docs/explore.md#reuse-an-editor-across-tabs).
If the editor can show cached data, [reuse a Playwright API helper](https://github.com/kyungseopk1m/stateprint/blob/main/docs/explore.md#read-saved-values-through-an-existing-helper)
to check the saved record. Preview can [suggest a mapping from an existing API assertion](https://github.com/kyungseopk1m/stateprint/blob/main/docs/explore.md#find-a-read-in-an-existing-test).
Review it before choosing `--infer-read`. Execution requires `--run`.

## Test two edits with your own helpers

Already have a page object or an API reader?
[`stateprint.concurrentEdit`](https://github.com/kyungseopk1m/stateprint/blob/main/docs/concurrent-edit.md)
runs a pair of edits in either order and checks what each tab loaded and what
the server kept. For two text fields, [reuse your locators and one Save button](https://github.com/kyungseopk1m/stateprint/blob/main/docs/concurrent-edit.md#reuse-two-inputs-and-one-save-button).
Use `stateprint.editCases` to register four independent tests.

## Add a check to an existing Playwright test

Your test selects two documents, calls `await deleteSelected()` and checks
that both are gone. What if the same click also deleted a third?

Add `import { stateprint } from 'stateprint';` to your spec. Replace the
delete call and the assertions on stored IDs with this block. Keep your UI
assertions. If you previously polled for the deletion, [set a timeout](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#timing-and-failures)
such as `timeoutMs: 2000`. The default is one read after the action.

```ts
await stateprint.verify({
  readAll: listDocumentIds,
  action: deleteSelected,
  expect: { removed: ['alpha', 'beta'], retained: '*' },
});
```

- `listDocumentIds()` fetches **all** stored IDs on each call. A filtered
  view can make an archived document look deleted.
- `deleteSelected()` clicks and waits for completion. Pass the function
  without calling it. Stateprint skips the click if either ID is already missing.
- `retained: '*'` protects every other original ID. New IDs are allowed.

For paginated APIs, fetch every page and [check the total](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#detect-incomplete-reads).
If you can only [look up specific IDs](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-bulk-delete),
name the ones to protect with `retained: ['gamma']`.

[Try the check in a single Playwright spec](https://github.com/kyungseopk1m/stateprint/tree/main/examples#try-a-delete-without-a-browser)
using in-memory SQLite. Stateprint needs no Playwright plugin.

## Try it in Node

An import adds both products you asked for and drops one you already had.
Save this as `try.mjs` and run `node try.mjs`. It should fail.

```js
import { stateprint } from 'stateprint';

let ids = [1];

await stateprint.verify({
  name: 'Import products',
  readAll: () => ids,
  action() { ids = [2, 3]; },
  expect: { created: [2, 3], retained: '*' },
});
```

```text
StateprintError: Import products
Expected to stay present: [1]
Created: [2,3]
```

Remove `retained: '*'` and the same import passes. To fix the import, keep
the check and change the assignment to `ids = [1, 2, 3]`. See how this
[happens in SQLite](https://github.com/kyungseopk1m/stateprint/tree/main/examples#catch-a-lost-row-in-sqlite).

## Check a save

A stale form can save the right name and overwrite a teammate's change to
the city. [Run the two-tab example](https://github.com/kyungseopk1m/stateprint/tree/main/examples#two-tabs-one-lost-edit)
or adapt the snippet below.

Put the import at the top of your spec and the call inside your test.
This example uses Playwright's `page` fixture and a configured `baseURL`.
Fill in Sam before running the check. Adapt the endpoint and error format,
including errors returned with HTTP 200.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Rename profile',
  async read() {
    const response = await page.request.get('/profile');
    try {
      if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
      const profile: { name: string; city: string; error?: string } = await response.json();
      if (profile.error != null) throw new Error('Read failed in the app');
      return { name: profile.name, city: profile.city };
    } finally {
      await response.dispose();
    }
  },
  async action() {
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Profile saved', { exact: true }).waitFor();
  },
  expect: { saved: { name: 'Sam' }, unchanged: '*' },
});
```

Stateprint reads the profile before and after the click. If the name changes
to Sam but the save also overwrites the city, the test fails with

```text
StateprintError: Rename profile
Expected to stay unchanged: ["city"]
Matched: ["name"]
```

`unchanged: '*'` checks every other field returned by `read()`. Here that's
just `city`. Leave out fields like `updatedAt` that change on every save.
If the name was already Sam, Stateprint skips the click and reports
`ALREADY_MATCHED` so the test can't pass without exercising the save.

## Learn more

- [Check two records in the same read](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-two-records-in-the-same-read)
- [Try the offline playground](https://github.com/kyungseopk1m/stateprint/tree/main/examples#offline-playground)
- [Protect arrays and nested fields](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#compare-arrays-and-nested-fields) (since 0.3.0)
- [Check a batch import](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-batch-import)
- [Check a bulk delete](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-bulk-delete)
- [Catch an unexpected tag created by a removal](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#protect-a-tag-list) (since 0.3.0)
- [Retry a slow write or check for a rollback](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#timing-and-failures)
- [Reproduce a partial write in CouchDB](https://github.com/kyungseopk1m/stateprint/tree/main/examples#reproduce-a-partial-delete-in-couchdb)

[Contributing](https://github.com/kyungseopk1m/stateprint/blob/main/CONTRIBUTING.md) · [Security](https://github.com/kyungseopk1m/stateprint/security/policy) · [MIT license](https://github.com/kyungseopk1m/stateprint/blob/main/LICENSE)
