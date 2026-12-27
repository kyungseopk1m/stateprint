<p align="center">
  <img src="https://raw.githubusercontent.com/kyungseopk1m/stateprint/main/docs/logo.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Stateprint</h1>

Catch a save that overwrites another field, an import that loses rows,
or a delete that only partly succeeds. Stateprint checks the data before
and after one action in your Playwright test.

```sh
npm install -D stateprint
```

Requires Node.js 22 or later. Includes TypeScript types and has no runtime dependencies.
For a single value, Playwright's `expect.poll` is often enough. Use Stateprint
when you also need to check what a write left untouched.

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

The [local editor](https://github.com/kyungseopk1m/stateprint/blob/main/examples/playwright/profile.mjs)
exports `startProfile()`. Use `const app = await startProfile()` and
`await browser.newContext({ baseURL: app.baseURL })`. Open `/?full` in one
tab, then save Paris as the city in a second tab at `/`. In the first tab,
fill the name field with Sam and run the check below. Close the context
and call `app.close()` in your test's cleanup.

Import Stateprint at the top of your spec. Put the `verify` call inside
the test. Adapt the read to your API, including errors returned with HTTP 200.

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

- [Try the offline playground](https://github.com/kyungseopk1m/stateprint/tree/main/examples#offline-playground)
- [Protect arrays and nested fields](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#compare-arrays-and-nested-fields) (unreleased)
- [Check a batch import](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-batch-import)
- [Check a bulk delete](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-bulk-delete)
- [Catch an unexpected tag created by a removal](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#protect-a-tag-list) (unreleased)
- [Retry a slow write or check for a rollback](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#timing-and-failures)
- [Reproduce a partial write in CouchDB](https://github.com/kyungseopk1m/stateprint/tree/main/examples#reproduce-a-partial-delete-in-couchdb)

[Contributing](https://github.com/kyungseopk1m/stateprint/blob/main/CONTRIBUTING.md) · [Security](https://github.com/kyungseopk1m/stateprint/security/policy) · [MIT license](https://github.com/kyungseopk1m/stateprint/blob/main/LICENSE)
