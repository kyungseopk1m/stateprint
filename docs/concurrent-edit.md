# Check two edits to the same record

[Install Stateprint 0.4.0 or later](../README.md#installation) in your Playwright project.

Use this check when two editors are allowed to change different fields of the
same record. It tests one specific interleaving at a time. Writes happen in a
known order, even when both tabs are already open.

## Reuse two inputs and one Save button

If a page object already exposes two text inputs, return it from `open`.
Point each `input` at the locator on that editor and pass the existing
submit helper once. Keep the API or database lookup in `read`.

```ts
import { stateprint } from 'stateprint';
import { test, openProfile, readProfile } from './fixtures';

for (const scenario of stateprint.editCases) {
  test(scenario, async ({ context, profile }) => {
    await stateprint.concurrentEdit({
      scenario,
      open: () => openProfile(context, profile.id),
      read: () => readProfile(profile.id),
      first: { field: 'name', value: 'Sam', input: form => form.name },
      second: { field: 'city', value: 'Paris', input: form => form.city },
      save: form => form.submit(),
      close: form => form.page.close(),
      confirmAfterMs: 250,
    });
  });
}
```

Each locator needs `inputValue()` and `fill(value)`. Both fields must
start as strings. If the API represents an empty input as `null`, convert
that field to `''` in `read` only when the two mean the same thing.

Stateprint reads both inputs when it opens a form and
again after filling one field. It stops before submitting if the other
field changed unexpectedly. Return the locator for the editor passed to
`input` each time. A locator captured from the original page can point at
the wrong tab. Start with distinct values on a disposable record. If both
fields start with the same value, swapped locators can go undetected until
after the first save.

The shared `save` receives just the editor. Wait for all work triggered by
the click, including any second request or socket update. If your submit
helper also fills fields, use the per-field form below. Keep autosaves
and inputs that need conversion on that form too.

The [runnable example](../examples/playwright/concurrent.spec.mjs) starts its
own local server and demonstrates both a merge and a lost update. From the
repository root run `npm run demo:playwright` with Chromium installed.

## Reuse separate edit helpers

Suppose your test already has a disposable `profile` fixture, an editor helper
and a way to read the saved profile through the API. Keep the fixture and split
the original save into two operations. Both target values must differ from the
initial values.

```ts
import { stateprint } from 'stateprint';
import { test, openProfile, readProfile, saveName, saveCity } from './fixtures';

for (const scenario of stateprint.editCases) {
  test(`edit profile ${scenario}`, async ({ context, profile }) => {
    await stateprint.concurrentEdit({
      scenario,
      open: () => openProfile(context, profile.id),
      inspect: async page => ({
        name: await page.getByLabel('Name').inputValue(),
        city: await page.getByLabel('City').inputValue(),
      }),
      read: () => readProfile(profile.id),
      first: { field: 'name', value: 'Sam', save: saveName },
      second: { field: 'city', value: 'Paris', save: saveCity },
      close: page => page.close(),
    });
  });
}
```

## When a field saves on blur

Keep the input and the event that saves it together. Start waiting for the
response before changing the value. For example, if leaving a numeric field
saves the settings, supply this helper as the first edit's `save` and omit
`fill` for that edit.

```ts
import type { Page } from 'playwright';

async function saveRetention(page: Page, days: number) {
  const input = page.getByLabel('Backup retention');
  const settingsUrl = new URL('/api/settings', page.url()).href;
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url() === settingsUrl),
    input.fill(String(days)).then(() => input.press('Tab')),
  ]);
  if (!response.ok()) throw new Error('Could not save backup retention');
}
```

Use your application's exact settings URL and completion signal. If a blur
can trigger multiple writes, wait for the whole operation. Check the persisted
values with `read`. A combined helper cannot check for a refresh between
typing and submission.

## When one button sends two requests

The [two PATCH requests example](../examples/playwright/concurrent.spec.mjs)
saves the city and then the name on every click. Both requests succeed.
In the stale cases one of them restores the other tab's old value.

Use one shared `save` for both text inputs or pass the same helper to each edit. Click once and wait for the app
to finish both requests. If either operation fails, throw from the helper.
A fresh `read` should return both persisted fields, even if you have to read
two resources. Use a separate check for any other setting that could change.

## What each case does

The suffix names the edit that **writes first**. Give every test a fresh record
including on retries. Each test opens two editors and calls each save once
unless it stops early. Four passing cases perform eight real saves.

| Case | Open the second tab | Write order |
| --- | --- | --- |
| `serial:first` | After the first save is verified | Name then city |
| `serial:second` | After the first save is verified | City then name |
| `stale:first` | Before either save | Name then city |
| `stale:second` | Before either save | City then name |

1. Read the persisted baseline. Open the first editor. In a stale case, open
   both. Check that the editors loaded the baseline.
2. Save one field. Read the record and require the first change to persist
   while the other field stays untouched.
3. Inspect the second editor before writing. A serial editor must have the
   new value. A stale editor must still have the old one.
4. Save the other field and read again. Require both changes to be present.

Check the serial controls before interpreting a stale failure. A failure in
both modes can mean that the setup or a single save is already broken.

## Callback contract

- `open()` must return a distinct editor object each time. Use the same
  record ID, and wait for the form to finish loading. Two different wrappers
  for the same page cannot be detected. Clean up partial opens yourself.
- With per-field helpers, `inspect(editor)` returns both visible values without reloading or
  refetching the record. `read()` gets the same fields from an independent
  source such as an API, database or fresh browser context. Normalize both
  to strings, finite numbers, booleans or null. Only the two named own
  properties are compared. Other fields are ignored.
- Each per-field `save(editor, value)` edits its own field and waits for the app to
  finish. Use an arrow or a bound function for methods that depend on
  `this`. Neither the reporter nor the TypeScript compiler is required.
- Optional `close(editor)` runs for every returned editor in reverse order.
  Playwright can also close pages with its context fixture. Handle cleanup
  of seeded records separately, including on failure. If the check fails, its
  error takes precedence over cleanup errors. Otherwise cleanup failures are
  reported together as an `AggregateError`.
- For eventually consistent reads, set `timeoutMs` and `intervalMs` on
  the check. Each save has its own retry window. `confirmAfterMs` requires
  another matching read after a delay. Only persisted reads after writes
  are retried. See [timing](guide.md#timing-and-failures).

On `main` (unreleased), use `finalConfirmAfterMs` to override the second
save's confirmation delay, regardless of which field was saved first.
Omit it to keep using `confirmAfterMs` for both saves. Unlike the CLI,
the API defaults to no confirmation.

For example, with `confirmAfterMs: 500` and `finalConfirmAfterMs: 2000`,
the first save gets a check at 500 ms. The second gets checks at 500 ms
and two seconds from its first match. A slow intermediate read counts
toward that time. A shorter override replaces the earlier delay. Zero
disables confirmation for that save. Each read counts toward `attempts`.

With confirmation enabled, a final mismatch on the second save gets one
more read after the second delay and the retry window have both elapsed.
For example, a mismatch at 800 ms with an 800 ms delay and a 2.5-second
retry window gets its follow-up at or after 2.5 seconds. A changed
snapshot stops the check with `UNSTABLE_RESULT`. No save is repeated.
A recovery after the last read can still look like an overwrite.

Allow time for both saves and the final read in your test runner. If you
set `timeoutMs` to the entire Playwright test timeout, Playwright can end
the test before Stateprint can confirm a loss.

## Check for refreshes during input

A combined save helper can re-fetch data as the user types. The stale check
only establishes what the tab held **before** that helper ran. For explicit
submit buttons, split the input and submission to check again after typing.

```ts
first: {
  field: 'name',
  value: 'Sam',
  fill: (page, value) => page.getByLabel('Name').fill(value),
  save: submitProfile,
},
```

When an edit supplies `fill`, it must enter the value without submitting.
Stateprint then calls `inspect` again and checks **both** the new input and
the value that should still be loaded in the other control. If they differ,
it stops before calling `save`. Use the combined callback for autosave. No UI
check can rule out an update between the last inspection and the request.

## Interpret failures

A successful check returns the scenario, field order and read attempt counts
for the two saves. A `ConcurrentEditError` contains a code, scenario, phase and field
names. Its `confirmed` flag is true when a second read reproduced the same
final mismatch. It omits field values. Errors from your own helpers and other Playwright
output can include values.

| Code | Meaning |
| --- | --- |
| `ALREADY_MATCHED` | A target already equaled its baseline. No editor opened. |
| `EDITOR_MISMATCH` | A tab did not contain the expected values. A live update that refreshed the stale tab can cause this. |
| `FIRST_SAVE_MISMATCH` | The first change was missing or affected the other field. The second edit was skipped. |
| `OVERWRITTEN` | The second value persisted and the earlier field returned to its original value. |
| `SECOND_SAVE_MISMATCH` | The final record differed in another way. |
| `UNSTABLE_RESULT` | The fields listed changed between a final mismatch and its confirmation. |

Use `phase` to distinguish a bad initial value (`baseline`), a newly opened
form (`open`), a refreshed second tab (`recheck`), a change during input
(`filled`), and a mismatch on a persisted read (`persisted`) or its later
confirmation (`confirmation`).

If the application warns of a conflict, have the helper throw a distinct error
after verifying the prompt. The error propagates. Check the preserved first
value separately if this is your intended product behavior. Do not force a
second save through the warning. The library does not decide conflict policy,
detect all races, or roll back writes.
