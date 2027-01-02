# Generate a two-tab check

An editor opens the same record in two tabs. The first tab saves a new
name. The other saves a new city. Does the name survive? This experimental
command derives four Playwright checks from one narrowly defined edit.

Use a local test system with **disposable records**. Each generated test
must start with different initial and target values for both fields. Run
each against a fresh record. Shared records can make tests interfere even
when a single worker runs them in sequence. The CLI parses trusted local
source. It does not start a browser or execute the input file.

## Try it

Use Node 22 or newer and install the CLI and TypeScript in the Playwright project.

```sh
npm install -D stateprint typescript5@npm:typescript@5.9.3
```

The alias installs the JavaScript compiler API alongside TypeScript 7 without
changing your project's TypeScript version. Skip the alias if TypeScript 5.9
is already installed. The assertion API needs neither compiler.

Suppose `tests/profile.spec.ts` contains the following test. Here
`createProfile` seeds a unique record with values other than Sam and Oslo.

```ts
import { test, expect } from '@playwright/test';
import { createProfile, removeProfile } from './fixtures';

test('edit profile', async ({ page, request }) => {
  const id = await createProfile(request);
  await page.goto('/profiles/' + id);
  await page.getByLabel('Name').fill('Sam');
  await page.getByLabel('City').fill('Oslo');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved')).toBeVisible();
  await removeProfile(request, id);
});
```

```sh
npx stateprint generate tests/profile.spec.ts --title "edit profile" --cleanup removeProfile --dry-run
npx stateprint generate tests/profile.spec.ts --title "edit profile" --cleanup removeProfile --write
```

The first command checks for a source pattern. The second writes
`tests/profile.stateprint.spec.ts` beside the original. Existing output
is never replaced. The file uses Playwright and the original fixtures.
**Read it before running your suite.** Playwright can discover it during a
normal test run. Check for copied setup, hooks, secrets, external side
effects and missing cleanup. Fixtures and Playwright traces can contain
data from forms. Use synthetic inputs only.

```sh
npx playwright test profile.stateprint.spec.ts --workers=1
```

To run the four scenarios faster without shortening any checks, first
verify that every test creates a separate record and cleans up only
that record. When fixtures, sessions and setup can run concurrently,
let Playwright schedule the tests in parallel.

```sh
npx playwright test profile.stateprint.spec.ts --fully-parallel --workers=2
```

Keep one worker for shared setup. Parallel execution can run
`beforeAll` and `afterAll` more than once. A serial control still has
to pass before its stale case can establish a regression.

## Verify storage with a read helper

On `main` (unreleased), the generated tests can use an existing read-only
helper for the baseline and both saves. A cached form can show a value
the server dropped. The helper must return fresh data for the same record.
The generated spec needs `stateprint` in the Playwright project.

Suppose the example above imports `getProfile` from the same fixtures
and checks the record after the “Saved” message, before cleanup:

```ts
expect(await getProfile(request, id)).toMatchObject({
  data: { id, name: 'Sam', city: 'Oslo' },
});
```

Review the [suggested mapping](explore.md#find-a-read-in-an-existing-test).
If the arguments, ID and field order match, generate a new spec:

```sh
npx stateprint explore tests/profile.spec.ts --cleanup removeProfile
npx stateprint generate tests/profile.spec.ts --cleanup removeProfile --infer-read --write
```

If the original spec has a helper in scope but no supported assertion,
supply the mapping explicitly instead:

```sh
npx stateprint generate tests/profile.spec.ts --cleanup removeProfile \
  --read-helper getProfile --read-args request,id \
  --read-fields data.name,data.city --read-id data.id=id --write
```

List one field per input in source order. Only the first two are tested.
Arguments default to `page`. Use `--read-args none` for a zero-argument
helper. Review the helper before running the spec. It may run many times.
Neither mode falls back to the editor if the requested read fails.

The tests use [concurrentEdit](concurrent-edit.md). They compare the
editor with the baseline and poll storage after each save. A wrong ID,
a failed read or an editor mismatch fails the test without establishing
an overwrite. Use `--ready` when either input loads late.

By default, storage retries stop after 2.5 seconds per save. After a
match, the generated test checks again at 1.25 seconds. After the second
save it also checks at two seconds, when a background job might have
undone the first edit. Both times are measured from the match.

To watch for a rollback three seconds after the second save, extend only
the final check. A longer retry window alone won't help once values match.

```sh
npx stateprint generate tests/profile.spec.ts --infer-read --final-confirm-after-ms 3500 --write
```

See [storage timing](explore.md#storage-timing) to adjust both delays.
Regenerate existing tests to use the new defaults.

Check the serial control before investigating an `OVERWRITTEN` result.
A cached API or a later rollback can still mislead the check.
[Compare both modes on WordPress](field-notes.md#when-the-editor-shows-a-cached-value).

## What's supported

- A `.spec`, `.test` or `.e2e` file ending in `.ts` or `.js` with a literal
  `test('title', async ({ page }) => { ... })` and Playwright's `expect`.
  Use `--title` to pick a unique title in files with multiple tests.
- A stable URL for an existing record. All tabs must share authentication.
- Two or more awaited edits in the first save. The generator uses the
  **first two** text inputs or checkboxes. It warns if it omits further
  edits or paired combobox and option clicks. Keep the original test to
  cover those changes. If a skipped choice affects either input, discard
  the generated check.
- A save button whose locator contains save, update, apply or submit, or
  a local locator named saveButton or saveBtn. `--save` accepts a case-sensitive
  locator substring or the exact name of a helper called with just `page`.
  `triggerAutosave(page)` and `waitForAutosave(page)` are recognized by default.
  A helper must act on the supplied tab and wait for the write.
- An optional `--cleanup` helper called once after the save. The command
  copies that awaited call into a finally block. Keep its inputs available
  before the fills. Prefer teardown in fixtures.

### Editing a checkbox and a text field

Stateprint 0.3.0 expects two consecutive text fills followed by a save click.
[Install 0.4.0 or later](../README.md#installation) for the patterns in this section,
`--ready` and `--reopen`.

```ts
const notify = page.getByRole('checkbox', { name: 'Notify me' });
const saveButton = page.getByText('Save settings');
await test.step('Edit preferences', async () => {
  await page.getByLabel('Name').fill('Sam');
  await notify.uncheck();
  await saveButton.click();
});
```

Use direct page locators, local locator constants or page methods with
literal selectors. Values can be text literals or local constants.
An input click or clear directly before filling the same locator is
omitted. The command also accepts a literal text constant between edits.
One simple awaited `test.step` can wrap the edit and save. Put declarations
outside that step and use fixture teardown instead of `--cleanup`.

### Reopening the editor

If the original test opens an editor in a fixture, a new tab may show
only the record summary. Pass `--reopen "Edit profile"` when that exact
button opens the editor without saving. Only names starting with Edit,
Open or Show are accepted. This click runs on **every new tab**, including
verification reads. Never use a control that submits changes. Check the
application behavior before running the generated file. A single Advanced,
Advanced options or Advanced settings button between edits is replayed
on all tabs before reading the fields.

The generated spec omits later saves, post-save assertions and other
recognized tests. It can retain top-level code and hooks. Run the original
spec too. Review any nonstandard runner aliases. Creation flows, radio
groups, chained confirmations, arbitrary page objects, per-page mocks
and multi-step editors need [explicit assertions](guide.md). Some unsupported
inputs can still match syntactically.

### Waiting for the record

If both fields can show only empty strings or unchecked boxes before,
during or after the edit, the check stops before its first write. Those
values can also describe a form that has not loaded yet. Use a selector
that becomes visible only after the current record has loaded on every tab.

```sh
npx stateprint generate tests/profile.spec.ts --ready '[data-profile-loaded="true"]' --write
```

Use an indicator independent of the fields being tested. A container
visible throughout loading cannot establish readiness. Imported setup
helpers are opaque to the generator. Check that none of them navigates
through a wizard, submits a form or selects a different record on refresh.

## Read the results

For each field order, the serial control opens the second editor after
the first save. The stale case opens it beforehand. The check reads fresh
tabs after both writes by default. In the development version, if the fields still
differ after 1.5 seconds, the check opens another tab within Playwright's
assertion timeout. It keeps checking the original verification tab for
late-loading fields. A tab with missing inputs is skipped for that poll
so the other tab can still provide both values. Each additional tab
gets a chance to show both inputs before the next refresh is scheduled.
If that tab never shows the form, the check keeps watching both tabs
until the original assertion timeout. Check that the editor reopens
correctly before treating a timeout as evidence of a lost save.
The expected pair must appear together in one tab. Neither save is repeated.
This allows an editor that loads a snapshot of the record to catch up.
The failure message reflects the last completed comparison. These are
observations of the UI in a shared browser context. Verify persistence
separately if caching matters.

Only investigate a possible overwrite when the serial control passes,
the second save is visible and the final preservation assertion fails.
A reloaded editor, validation error, conflict warning, stale session or
timeout is inconclusive. Editors that render empty inputs before loading
values can also produce inconclusive failures. Some products intentionally use last-write-wins.
