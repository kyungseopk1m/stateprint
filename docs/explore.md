# Explore stale saves

An editor saves a new name. Someone with the old form still open saves a
city. If the name changes back, can you reproduce it on demand?

`stateprint explore` uses one existing Playwright test to try both save orders.
It can leave a failing Playwright spec for just the orders that lost a change.
This experimental command is on `main` and is absent from npm 0.3.0.

## Start with a preview

Install a local build in the **test project**. Use Node 22 or later, the project's
Playwright installation and TypeScript 5.9 (or the `typescript5` alias).
From the Stateprint checkout, run `npm ci` and `npm pack`. In the test project:

```sh
npm install -D /path/to/stateprint-0.3.0.tgz typescript5@npm:typescript@5.9.3
npx stateprint explore tests/profile.spec.ts
```

Preview parses source only. It prints the test and input line numbers, warnings
and reasons for skipping tests. Look for an edit like the
[profile example](generate.md#try-it). Inspect the source before running anything.

- Choose an existing record with two to four independent changes followed by
  one save. A test that only logs in, creates a record or edits one value is
  unsuitable. Classification is heuristic. Check the actual actions.
- Each run needs a fresh disposable record with initial values different from
  the targets. Seed it in a fixture or the setup of the test. Verify the URL
  opens the **same** editor in another tab in the same browser context.
- Use a trusted local checkout and an isolated test environment. The command
  runs real setup, hooks and writes, including the original test. The CLI
  cannot roll back data. Check your configuration, environment, authentication
  and any external services first. Stop other test watchers.

## Run one test

From the directory where you normally run Playwright:

```sh
npx stateprint explore tests/profile.spec.ts --title "edit profile" --cleanup removeProfile --project chromium --run --write
```

Omit `--write` for a report without keeping a spec. Both modes perform the
same edits. Use `--config <path>` for a nondefault configuration. If the file
has multiple eligible tests, select one exact literal title. Playwright must
list exactly one test in one project. The CLI checks discovery of a temporary
sibling before running the original. A restrictive `testMatch` may exclude it. Project dependencies are
skipped, so prepare any dependent setup first.

1. Run the unchanged test once. A failure, skip or ambiguous selection stops
   exploration. The reporter's observation of nested actions is informational.
2. For each field pair, change just one field and check both values in a new
   tab. Open the second editor **after** the first save. Save the other field
   and verify that both changes survived. This is the serial control.
3. Only for a passing control, repeat with both editors open **before** the
   first save. Verify the second editor still has the earlier values. Check
   the saved result in a fresh tab. Repeat in reverse order.
4. Keep a regression only when the first change reverts to its original value
   and the second change is present. With `--write`, each affected pair gets
   one sibling file such as `tests/profile.1-2.stateprint.spec.ts`. Existing
   files are never replaced. A later interrupted run can leave earlier results.

For three inputs, the pairs are 1–2, 1–3 and 2–3. Four inputs can take up to
25 test runs including the original, plus discovery calls. Each run starts
a separate Playwright process with one worker, no retries and no snapshot
updates. The CLI stops a child after three minutes. Setup and server startup
can dominate runtime. Temporary specs are written beside the source and
removed after each probe. Abrupt termination may require manual cleanup.

## Reuse a test that does more than edit

An input validation test might try two invalid values before submitting a
valid pair. Preview can suggest a starting line and an existing save helper.

```text
Line 12: inspect earlier steps before trying --edit-line 28 --save saveSettings
```

A suggestion leaves the test unsupported until you choose the options.
If the save helper alone selects the same inputs, the hint omits the line number.
In JSON the suggestion appears as `candidates[].hint`. The CLI looks for a single group
of consecutive inputs followed by a click or a named save helper and checks
that it can generate the probe. It cannot tell whether the earlier steps are
safe to repeat. Review the entire test and preview again.

```sh
npx stateprint explore tests/settings.spec.ts --edit-line 28 --save saveSettings
```

Use the line where the first awaited `fill`, `check` or `uncheck` call starts
inside the test body. **Every probe repeats the preceding setup, including
any earlier submissions.** Recheck the line after editing the file. Earlier failed
submissions must leave the editor showing the same values as a freshly opened tab. Avoid
flows that create external resources or send messages. When both initial
values are empty, pass a visible loaded-state marker with `--ready`.

The explorer follows local locator aliases across tabs.

```ts
const form = page.locator('form').first();
const name = form.getByLabel('Name');
await name.fill('Sam');
await form.getByLabel('City').fill('Oslo');
await form.getByRole('button', { name: 'Save' }).click();
```

Use literal selectors and simple options. A custom fixture returning a
locator, or a filter that captures another locator, can keep a reference to
the original tab. Use `concurrentEdit` for those cases.

If the URL loads a list and the test already calls `await openEditor(page)`
to open a dialog, try `--reopen-helper openEditor`. Stateprint repeats that
call with the new tab after navigation, including every read. The helper
must be called once before the selected inputs and take only the page.
Use a name beginning with open or show, such as `showDetails`. Check
that it always selects the same record, even after a rename. A helper that
creates, changes or submits data is unsafe here. Choose either this option
or `--reopen`.

The explorer ignores page setup in other tests removed from a probe. Setup
in the selected test or shared hooks can still block exploration. When
writing two failing orders from a `test.describe.serial` group, the generated
file uses `test.describe` for that group so a failure does not skip the other
order. Run with one worker and a fresh record per test. If project settings
or `test.describe.configure` still enforce serial execution, run each order
separately with `--grep "0 stale"` and `--grep "1 stale"`.

## Read the result

| Exit | Meaning |
| --- | --- |
| 0 | Eligible preview, or all tested orders preserved both changes |
| 1 | Invocation, file, missing dependency or interruption error |
| 2 | Unsupported input or incomplete evidence |
| 3 | At least one possible overwrite, even if other orders were inconclusive |

Add `--json` for structured results. `candidates[].fields` and `results[].fields`
are source line numbers. Within each pair, `first: 0` means the earlier input
was saved first and `first: 1` means the later one was saved first. Check
`orders` and `issues` for partial results. A loss in the serial control also
needs investigation, but it cannot establish a stale-only regression.
When discovery or setup fails, run the original directly with Playwright to
see its full diagnostics. If a runner is interrupted or times out, the
`interrupted` report includes previously completed pairs and their files.
Check fixture cleanup manually after an interruption.

Review the generated code before adding it to your suite. Run the new file
with Playwright and confirm the failure is `OVERWRITTEN (persisted)`. The
spec uses the local Stateprint library. If your fixture resets only once per
suite, run each order separately or fix the fixture before keeping the spec.
Verify the stored values through your API or database and check the product's
conflict policy. Whole-form replacement may be intentional.

## Limits and options

- The [generator's supported patterns](generate.md) apply. Exploration also
  recognizes simple file-local locator factories such as
  `const section = (page) => page.locator('main')`. Use `--save saveSettings`
  to identify a helper like `await saveSettings(page, user)` where `user` is
  a local constant. Check that the helper uses the page it receives.
- Only the chosen pair is edited. Other edits, option selections and later
  assertions are omitted. Use `--cleanup removeProfile` to retain a matching
  cleanup call. Prefer per-test teardown. Generated files can contain source
  literals and setup code. Review them before sharing.
- Use `--ready <css>` for a visible marker that proves the form is loaded.
  Without it, an entirely empty or unchecked pair gets a brief wait and may
  yield `NEEDS_READY`. An editor can also show partial defaults while loading.
  Use `--reopen "Edit profile"` only for a button that safely opens the form.
- Fresh tabs observe the UI, including caches and session state. The check
  polls after writes for up to 2.5 seconds and confirms a matching result
  after 150 ms. It cannot prove database durability or simulate separate users.
  For custom page objects, rich text, autosave, or an independent API read,
  use [concurrentEdit](concurrent-edit.md) directly.
