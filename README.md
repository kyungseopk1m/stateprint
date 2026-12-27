<p align="center">
  <img src="https://raw.githubusercontent.com/kyungseopk1m/stateprint/main/docs/logo.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Stateprint</h1>

Verify what your app actually saved or deleted in a Playwright test.

```sh
npm install -D stateprint
```

Requires Node.js 22 or later. Includes TypeScript types and has no runtime dependencies.

## Check a save

A stale form can save the right name and overwrite a teammate's change to
the city. This test checks both fields. The profile editor is open, the
name field contains Sam, and Playwright has a `baseURL` configured.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Rename profile',
  async read() {
    const response = await page.request.get('/api/profile');
    if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
    const { name, city }: { name: string; city: string } = await response.json();
    return { name, city };
  },
  async action() {
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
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

## Learn more

- [Check a bulk delete](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#check-a-bulk-delete)
- [Retry a slow write or check for a rollback](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#timing-and-failures)
- [Try the offline demo, SQLite or CouchDB](https://github.com/kyungseopk1m/stateprint/tree/main/examples)
- [Preview the unreleased collection checks](https://github.com/kyungseopk1m/stateprint/blob/main/docs/guide.md#collection-checks-on-main)

[Contributing](https://github.com/kyungseopk1m/stateprint/blob/main/CONTRIBUTING.md) · [Security](https://github.com/kyungseopk1m/stateprint/security/policy) · [MIT license](https://github.com/kyungseopk1m/stateprint/blob/main/LICENSE)
