# Explore stale saves

An editor saves a new name. Someone with the old form still open saves a
city. If the name changes back, can you reproduce it on demand?

`stateprint explore` uses one existing Playwright test to try both save orders.
It can leave a failing Playwright spec for just the orders that lost a change.
This command is experimental.

## Start with a preview

[Install Stateprint 0.4.0 or later](../README.md#installation) in your test project.
Use Node 22 or later and the project's Playwright installation.
Skip the compiler alias if the project already uses TypeScript 5.9.

```sh
npm install -D typescript5@npm:typescript@5.9.3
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

## Storage timing

On `main` (unreleased), `explore` and `generate` accept timing options
with `--infer-read` or `--read-helper`. Saved tests keep the settings.
Check `readTiming` in the JSON report from `explore --json`.

| After storage first matches | First save | Second save |
| --- | --- | --- |
| Default rechecks | 1.25 s | 1.25 s and 2 s |
| `--confirm-after-ms 500` | 0.5 s | 0.5 s |
| `--confirm-after-ms 500 --final-confirm-after-ms 2000` | 0.5 s | 0.5 s and 2 s |

The second save is where a stale tab can undo an earlier edit. The
defaults allow extra time for this without delaying the first save by
the same amount. The two-second delay includes the earlier check.
For immediate matches, budget about 3.25 seconds per scenario for
confirmation, plus the time needed to edit and read.

Use positive whole milliseconds. Pick the setting that fits the app.

- `--read-timeout-ms` (default 2500) limits retries while a write has yet
  to appear. It does not cancel a read in progress.
- `--confirm-after-ms` sets the delay for both saves. Shorten it only
  when you know how long the first save takes to settle.
- `--final-confirm-after-ms` overrides the second delay. If longer, it
  keeps the earlier check too. If shorter, it replaces that check.

```sh
npx stateprint explore tests/profile.spec.ts --infer-read --confirm-after-ms 500 --final-confirm-after-ms 2000 --run --write
```

A mismatch on the second save needs a stable follow-up read. That read
waits for both the final delay after the mismatch and the retry window
to expire. A recovery gives `UNSTABLE_RESULT` and no regression for
that order.

These checks sample storage. Changes between reads or after the last
read can go unnoticed. Allow enough time in the Playwright test timeout
for both saves, retries and confirmation reads. During `explore --run`,
each Playwright process also has a three-minute limit, including startup.

## Run one test

From the directory where you normally run Playwright:

```sh
npx stateprint explore tests/profile.spec.ts --title "edit profile" --cleanup removeProfile --project chromium --run --write
```

Omit `--write` for a report without keeping a spec. Both modes perform the
same edits. Use `--config <path>` for a nondefault configuration. If the file
has multiple eligible tests, select one exact literal title. Playwright must
list exactly one test in one project. The CLI checks discovery of a temporary
sibling before running the original in the default mode. With `--runtime` or
`--dom`, the original runs before Stateprint can build a probe.
A restrictive `testMatch` may exclude the sibling. Project dependencies are
skipped, so prepare any dependent setup first.

1. Run the unchanged test once. A failure, skip or ambiguous selection stops
   exploration. The reporter's observation of nested actions is informational.
2. For each field pair, change just one field and read both values back.
   The default reader opens a new tab. Open the second editor **after** the first save. Save the other field
   and verify that both changes survived. This is the serial control.
3. Only for a passing control, repeat with both editors open **before** the
   first save. Verify the second editor still has the earlier values. Check
   the saved result with the same reader. Repeat in reverse order.
4. Keep a regression only when the first change reverts to its original value
   and the second change is present. The probe reads again to confirm
   the mismatch. A changed result is inconclusive
   (`UNSTABLE_RESULT`) and produces no regression for that order. If both
   edits initially survive and a later read shows a loss, one more
   read must confirm it.
   With `--write`, each affected pair gets
   one sibling file such as `tests/profile.1-2.stateprint.spec.ts`. Existing
   files are never replaced. A later interrupted run can leave earlier results.

For three inputs, the pairs are 1–2, 1–3 and 2–3. Four inputs can take up to
25 test runs including the original, plus discovery calls. Each run starts
a separate Playwright process with one worker, no retries and no snapshot
updates. The CLI stops a child after three minutes. Setup and server startup
can dominate runtime. Temporary specs are written beside the source and
removed after each probe. Abrupt termination may require manual cleanup.

## Find a read in an existing test

Start with the original spec. Preview parses the file without loading it.

```sh
npx stateprint explore tests/profile.spec.ts --json
```

For example, suppose a test already ends like this.

```ts
await page.getByLabel('Name').fill(name);
await page.getByLabel('City').fill('Oslo');
await page.getByRole('button', { name: 'Save' }).click();
expect(await getProfile(request, user.id)).toMatchObject({
  data: { id: user.id, city: 'Oslo', name },
});
```

Preview suggests `getProfile(request, user.id)` with `data.name,data.city`
in **input order** and an ID check against `user.id`. Review the helper's
implementation and the field paths. A name like `getProfile` cannot tell
you whether it writes, serves cached data or selects the right record.

- A candidate's `readHint` is a complete mapping for an eligible editor.
  The default still reads the editor. Pass `--infer-read` to select the
  suggestion. The CLI recomputes it from the current file on every run.
  Missing or ambiguous mappings stop execution before the original test.
  Use the explicit options below separately to override a suggestion.
- `readAssertion` points to a possible lookup for manual inspection. It
  may include paths even for a dialog or an array the CLI cannot replay.
  A click, blur or clock advance can precede a read without saving anything.
  Repeated checks of one helper can point to its first call. A location
  alone cannot establish a successful save or a complete field mapping.
  This diagnostic never authorizes a run.

```sh
npx stateprint explore tests/profile.spec.ts --infer-read
# After review, on isolated disposable data
npx stateprint explore tests/profile.spec.ts --infer-read --run --write
```

For replay, use a single awaited lookup followed by positive `toBe`,
`toEqual`, `toStrictEqual` or `toMatchObject` checks. Simple `const`
aliases, Playwright `APIResponse.json()` and a direct `expect.poll(() => getProfile(...))`
can work. For a standard Fetch response, return the parsed JSON from the
helper. Stateprint cannot determine a helper's return type from its name.
Probes call the helper directly and do not copy polling retries.
Use a helper that returns fresh data on each invocation. Each input needs
one distinct match by literal text, local name or boolean. For checkboxes
and numeric or empty literals a selector string must also name the field.
Keep the lookup key independent of the values being edited. An asserted
`id` must belong to a parent of all matched fields. A literal status wait
such as `await expect(page.getByRole('status')).toHaveText('Saved')` can
precede the lookup. On `main` (unreleased), a literal visibility check such
as `await expect(page.getByText('Saved')).toBeVisible()` also works.
These waits are omitted from the generated probes. The CLI skips
computed arguments, repeated values, multiple lookups and partial checks.
Review JSON before sharing it. Suggestions include code identifiers and
field paths, without the asserted values.

## Read saved values through an existing helper

A new tab can show a stale copy even after a successful save. If your test
already has a read-only API helper, use it for the baseline and every
post-save check. The browser still performs the edits and verifies both
fields in each open editor. This changes the source of the verdict. It
doesn't compare two sources or fall back to the screen on a read failure.

Suppose the spec imports `getProfile(request, id)`, which returns
`{ data: { id, name, city } }`. Its test receives the `request` fixture,
sets up `const user = ...`, then fills Name and City in that order.
Preview the mapping without executing the spec.

```sh
npx stateprint explore tests/profile.spec.ts \
  --read-helper getProfile --read-args request,user.id \
  --read-fields data.name,data.city --read-id data.id=user.id
```

Check the helper and the record first. Add `--run --write` to run the
original and the probes and keep confirmed failing orders. The generated
spec uses the same helper, arguments, ID check and field mapping.
Use the same build of Stateprint in the CLI and test project.

- `--read-helper` names a function already in scope, including an imported
  alias, a fixture or a method like `api.getProfile`. The default argument
  is `page`. Use `--read-args page.request,user.id` for two arguments or
  `--read-args none` for a function with no arguments. Supply names and
  dot paths only. Put any extra logic in the spec. A helper can run many
  times, so it must never write, navigate or return a memoized response.
- `--read-fields` needs one distinct path per selected input, in source
  order. For three inputs use e.g. `name,city,settings.enabled`. Pairing and
  reversing the saves never change the mapping. A helper can return a JSON
  object or a Playwright APIResponse with a successful status and JSON body.
  Checkboxes require booleans. Text inputs accept strings and finite numbers
  (converted to strings). Normalize dates, nulls and formatted values in
  your helper. Check application-level errors before returning a record.
- `--read-id data.id=user.id` checks a returned path against an expected
  string or safe integer captured before the first read. Types must match.
  Use an immutable ID from the fixture. Omit this option only if the helper
  guarantees the record identity itself, for example a current-user endpoint.
  A matching ID alone cannot establish freshness or prove database durability.

The report identifies the selected `readSource` as `editor` or `helper`.
A thrown helper error or unsuccessful API response yields `READ_FAILED`.
A missing or invalid field gives `READ_FIELD_MISMATCH`. A different ID
gives `READ_ID_MISMATCH`. These make the affected order inconclusive.
Check the helper directly with Playwright. The CLI omits response data.
If the helper confirms both saves but the UI loses a value, investigate
cache invalidation or rendering separately.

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

## Match two changes to a save request

If a test mixes text edits with other controls, try the opt-in DOM check.
Use a disposable record and reset it **before every test**. This runs the original
test, then submits again from a temporary sibling copy before the usual probes.
The copy needs a locally installed version of Stateprint with the `stateprint/dom`
export. Keep Playwright traces and other artifacts private.

```sh
npx stateprint explore profile.spec.ts --title "edit profile" --dom --run --runtime-pair 16,17 --json
```

`--dom` implies `--runtime`. Omit the line numbers for exactly two direct
locator fills. Otherwise select two separate lines. Keep both awaited fills and
one Save, Update, Apply or Submit click or `saveChanges(page)` call directly
in the test body. A selected `fillSomething(locator, value)` can run in the
observed copy, but probes use plain fills. Explicit selection can omit other
text edits, Enter-confirmed chips and uploads. Review the generated test
before keeping it. It covers only the selected pair.

Both inputs must change and retain distinct nonempty values until submit.
During that action and the next 250 ms, one same-origin main-frame POST, PUT or PATCH must contain
both values exactly once as top-level JSON strings or URL-encoded fields and
return 2xx. The report records the method. This is a correlation. A matching
analytics request or a mocked response can mislead it. Check persistence
in a separate check. Neither `--dom` nor `--runtime` accepts read overrides.
Nested payloads, converted numbers, redirects and delayed autosaves may yield no match.

If the original passes but the shape is unsupported, the copy fails or the
request cannot be verified, `dom` reports `unsupported`, `inconclusive` or
`unverified` respectively. No probes run in those cases. Use synthetic data
only. Input and key filters cannot recognize every sensitive field.

## Observe one test at runtime

Use this when preview cannot tell which inputs reached a save. Review the
whole test, its fixtures and teardown first. **The original runs before
eligibility is known**, including any earlier submissions. Use disposable
local data with a fresh record or a complete reset before every test.

```sh
npx stateprint explore profile.spec.ts --runtime --title "Edit profile" --run --json
```

Select one project if needed. Stateprint lists the selected test, runs it
once and checks the Playwright reporter's action locations against the
original source. If it finds a single supported save and two to four
fields it proceeds to serial and stale probes. Add `--write` to keep
regressions. The original file stays unchanged.

Use `--runtime-pair 16,17` to choose two observed input lines, including
on larger forms. Read the reported `trace.fields` first. Running again
repeats the original. Repeated fills use the last observed location.
A pair can omit other fields and intermediate value assertions. Check
whether these affect validation or other saved values. For a menu-driven
setup, review all earlier actions before authorizing them with
`--edit-line` at the first selected field.

The trace contains source line numbers and whether the save occurred
outside the spec. It contains no input values or locator text. Field
expressions come from the spec. Normal Playwright artifacts and generated
tests can still contain private data. Review them before sharing.

Supported cases include direct input lines followed by a save button or
a named `saveProfile(page)` helper in another file, and simple local
input helpers. A successful original with no verified mapping is
unsupported. Multiple save groups, controls inside external page objects,
custom switches, file uploads and conditional actions can prevent replay.
Use the static options for explicit helpers and API reads.

## Split an input helper

When one call fills several fields, select the helper in the original spec.

```ts
async function fillProfile(page: Page, name: string, city: string) {
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('City').fill(city);
}

// Inside the existing edit test
await fillProfile(page, 'Sam', 'Oslo');
await page.getByText('Save').click();
```

```sh
npx stateprint explore tests/profile.spec.ts --edit-helper fillProfile
```

Preview reports lines inside the helper. The original test calls it as
usual. Each probe edits one field per tab and keeps the separate save.
For a local class instance use `--edit-helper editor.fillProfile`.
For a named import from `./fields`, add `--helper-file fields.ts` to
read the sibling source without loading the module. Check that the runner
resolves the same file. Use trusted sources and disposable data.

Call the helper exactly once. Use public locators. TypeScript private and
protected members may fail type checking outside the class.
Choose a fill, edit, enter or set helper with two to four awaited fill,
check or uncheck calls. Pass the page first to a standalone function.
Fill values can come from positional arguments or simple properties of
an inline object. Branches, loops, nested actions and saves inside the
helper are unsupported. Use separate lines for the inputs.

## Reuse an editor across tabs

`explore` can bind one page object per tab. Start with the original test.

```ts
const editor = new ProfilePage(page);
await editor.open(record.id);
await editor.name.fill('Sam');
await editor.address().getByLabel('City').fill('Oslo');
await editor.save();
```

If the URL already opens the editor, preview with no extra settings. If
each tab needs the opening step, select the existing call by name.

```sh
npx stateprint explore tests/profile.spec.ts --reopen-helper editor.open
```

Each new tab visits the original editor URL. Stateprint constructs another
`ProfilePage` with that tab and calls the selected opener. Fields, aliases
and the save use the same instance. A locator from another page stops the
check. Simple factories such as `profileDriver(page)` and save buttons such
as `editor.saveButton.click()` work too. Review constructors, getters and
locator methods first. They can run repeatedly and must never write data.
Use an immutable key that identifies the record even after a rename.

### A fixture supplies the object

If the spec imports `test` from a module that also exports
`editorDriver(page)`, keep the original fixture and name its factory.

```sh
npx stateprint explore tests/panel.spec.ts --page-object editor=editorDriver
```

For an exported class use `--page-object editor=new:PanelEditor`.
A fixture alias such as `{ authedPage: page, editor }` is supported with
this option. Only the generated file imports the named export. Preview
checks the syntax, so verify that the export exists and returns the same
kind of object. It must need only a page. New tabs share the browser
context and cannot inherit listeners or routes attached to the first page.

### An opener returns a dialog

An existing test can store the result of opening or saving.

```ts
const dialog = await openEditor(page);
await nameInput(dialog).fill('Sam');
await dialog.getByLabel('City').fill('Oslo');
const response = await saveAndWait(page, dialog);
```

```sh
npx stateprint explore tests/customer.spec.ts --reopen-helper openEditor --save saveAndWait
```

A local selector like `const nameInput = root => root.getByLabel('Name')`
can receive the new dialog. The original test keeps its response assertions.
Probes await the save and discard its response. They read the saved values
independently. The CLI can suggest both options in `candidates[].hint`.

Openers must be awaited once before the selected inputs. Use a name
beginning with open, show or startEdit. Simple calls may also pass literal
arguments or dot paths from earlier local constants independent of the page.
Choose either `--reopen-helper` or `--reopen`. Check that the opener
does not create, change or submit a record. For multi-stage edits, several
page objects or custom save sequences, use [concurrentEdit](concurrent-edit.md).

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
If `issues[].reason` is `MISSING_STATEPRINT`, the test project may be
missing Stateprint or using an older build without the selected options.
If `issues[].reason` is `UNCONFIRMED_OVERWRITE`, the local library reported
a loss without confirming it. Check that the CLI and the test project's
Stateprint dependency use the same build.

When discovery or setup fails, run the original directly with Playwright to
see its full diagnostics. If a runner is interrupted or times out, the
`interrupted` report includes previously completed pairs and their files.
Check fixture cleanup manually after an interruption.

Review the generated code before adding it to your suite. Run the new file
with Playwright and look for `OVERWRITTEN (persisted)` or
`OVERWRITTEN (confirmation)`. The latter means the loss appeared after an
initial match. Both require two matching observations of the loss during
exploration. If your fixture resets only once per suite, run each order
separately or fix the fixture before keeping the spec.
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
- Fresh tabs observe the UI, including caches and session state. Editor
  checks use a 2.5-second retry window and a 150 ms confirmation delay.
  [Storage checks](#storage-timing) use a longer delay by default. In both
  modes on `main`, confirming a final mismatch also waits for the retry
  window to end. Changes after the last read can go unnoticed. The check
  cannot simulate separate users.
  For more complex page objects, rich text, autosave, or more complex reads,
  use [concurrentEdit](concurrent-edit.md) directly.
