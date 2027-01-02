# Record one edit

Use this experimental command with a **trusted local app and a disposable record**.
By default, one demonstration starts a series of real writes.
To [check a compound save once](#check-a-compound-save-once), use
`--check-save` with a driver. Both modes can overwrite data, run
webhooks and leave the record changed even on failure. Disable external
integrations, check that the app does not proxy to production, use synthetic data and reset the fixture afterwards.

[Install Stateprint 0.5.0 or later](../README.md#installation) in your test project.
Recording and replay require Playwright 1.34 or later.
Stateprint checks for `locator.and()` before navigating to the editor.
The demo and `--write` require Playwright 1.38 or later for the test runner.
In 0.6.0 the recorder loads `playwright` and the generated spec imports
`playwright/test`. If your package manager only exposes `@playwright/test`,
add `playwright` at the same version as your runner.

On `main` (unreleased), the recorder also supports projects that install
only `@playwright/test` 1.38 or later. For 1.34–1.37 install `playwright`
directly to record without generating a test. With `--write`, it looks for the runner from the
spec directory and uses that package in the generated import. If both
packages are in the same directory, it prefers `@playwright/test`.
Make sure that directory can resolve `stateprint/record` too. The CLI
checks these dependencies before loading your driver. For a monorepo,
keep the spec in the trusted project where you run your tests.

For a new project, run `npm install -D playwright` and `npx playwright install chromium`.

Use an existing directory under Playwright's `testDir` and a filename that
matches `testMatch`. The examples assume `testDir: './tests'` and a Chromium
project named `chromium`. Adjust the path and project name for your setup.

```sh
npx stateprint record http://localhost:3000/profiles/42 --run --write tests/lost.spec.ts
```

1. Wait for the terminal prompt. In Chromium, change two populated text
   inputs or textareas to distinct nonempty values.
2. Click Save once, wait for the app to finish and press Enter in the terminal.
3. A new editor must show both changes. The terminal then lists the two
   fields with their old and new values, the button and the write URL.
   Type `y` or `yes` to continue. Press Enter without an answer to stop
   before replay. The URL is shown in full, including any query. When
   resuming, only the write path is available.
4. Leave the browser alone while Stateprint tries both save orders. This
   saves the record up to 12 more times. A generated regression for both
   directions saves it up to 6 times in **one project with no retries or repeats**.
   Each additional attempt can write again, even with a single worker.

Use a direct loopback URL without credentials, query or fragment. For login
pass a private Playwright `--storage-state local.json`. Use
`--ignore-https-errors` only for a local test certificate.
Never record secrets or personal data. The optional new spec includes the URL,
write path, field names, selectors and **both old and new values** in plain
text. Review it locally. The CLI does not copy browser state into the spec.

## Upgrading from 0.4.0 to 0.5.0

- Use [`--check-save`](#check-a-compound-save-once) to measure a single
  compound action. Keep the `saveCheck` export in a dedicated driver.
  The regular recorder refuses that export to avoid accidental replay.
- If your driver exports [`isRejected`](#identify-a-rejected-save-with-http-200),
  a refused stale save can now report `rejected` with exit 2. Without
  this opt-in check the same mismatch stays inconclusive.
- Re-record native form submissions to get the new destination checks.
  Specs from 0.4.0 lack the `formPost` marker and skip these checks.
  If a development build recorded `formPost` without `formIdentity`,
  replay will block a form containing recognized IDs. Record it again.
  If a hidden ID such as `form_build_id` changes on every page load,
  the demonstration can save once but replay will block the next submission.
  See [Drupal node forms](#replay-a-drupal-node-edit) for one supported case on `main`.
  Use a separate Playwright test for other forms with rotating IDs.
- A change between scenarios stops the run before reset, even if both
  values appeared in the demonstration. An invalid scenario never triggers a reset.
- A failed final check returns exit 2 at `verify` without writing a spec.
  An interrupt at the prompt or during verification returns exit 130.
- Save failures can include [a field comparison](#when-a-save-returns-http-200-but-a-field-differs).
  Use `status` and `stage` for automation. Diagnostic text can change.
- `leftover()` can throw if a verification tab writes or its closing changes
  what the read helper returns. The CLI reports `left: null` in that case.

## Try the demo

You can try the recorder before connecting your own app.
In your test project, run

```sh
npm install -D stateprint playwright
npx playwright install chromium
npx stateprint demo
```

The command starts an in-memory profile editor on a random loopback port.
It records one edit with a read helper, checks both save orders and generates
`lost.spec.ts` in a temporary directory. Two failures are expected on the first run.

```text
2 failures in lost.spec.ts. Each tab sent the whole profile.
  Saving the city reverted the name from Lee to Ada.
  Saving the name reverted the city from Oslo to York.
```

Each tab then sends only the fields it changed. The same two tests run again.
The command exits successfully only if it reproduces both overwrites and
both tests pass after the change. It removes the temporary tests and stops
the editor. It does not load your Playwright config or accept a URL.
The demo uses a temporary project with a local Playwright installation.
It does not inherit custom Node loaders or Playwright launch overrides.
Use [record](#record-one-edit) with disposable data to test your own app.

## Edit by hand with existing helpers

Pass `--helpers` to open a dialog or cross-check
the saved record without scripting the edit. For example, an existing
module might export both functions. Either one is enough.

```js
// profile.mjs
export async function open(page) {
  await page.getByRole('button', { name: 'Edit profile' }).click();
  await page.getByLabel('Name').waitFor();
}

export async function read(request, url) {
  return request.get(new URL('/api/profile', url).href);
}
```

```sh
npx stateprint record http://localhost:3000/profile --helpers profile.mjs --run --write tests/lost.spec.ts
```

Use a trusted JavaScript module (`.mjs` for ESM). Importing it runs its top-level code. Stateprint
calls `open` after each navigation and uses [read](#cross-check-a-saved-record)
to check the same record. Neither function should save. Even if the module
exports `edit`, you still edit in Chromium and confirm replay in the terminal.
Choose either `--helpers` or `--driver`. Keep the module with the generated test.

If a stale save reverts a field, the terminal names both fields.
For example, `Saving "city" from a stale tab reverted "name".` means
the name was saved first and the older tab undid it while saving the city.
The JSON report uses `stale:first` for this order if you edited the name first
during the demonstration. It omits field names and values.

## Repeat the demonstration in CI

```js
// edit.mjs
export async function edit(page) {
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('City').fill('York');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Profile saved').waitFor();
}
```

```sh
npx stateprint record http://localhost:3000/profiles/42 --driver edit.mjs --run --write tests/lost.spec.ts --json
```

A trusted driver runs headlessly and **skips the confirmation**. Its
`edit(page)` runs once. If navigation needs a dialog, export an additional `open(page)` to open it after every
visit. It must always select the same record and wait for loaded values
without saving. For asynchronously loaded forms, also use this hook to wait
for a reliable ready marker. Stateprint waits briefly for blank fields, but
a placeholder value can appear before the real data. The generated spec imports that opener from the driver.
Keep the module free of top-level side effects.

If your editor commits input on blur, export `beforeSave(page)`.
Replay calls it after filling and before checking
the button, including during resets. Call the same helper yourself in
`edit` before clicking Save. It must finish within eight seconds and
must not save or change either field.

```js
export async function beforeSave(page) {
  await page.keyboard.press('Tab');
  await page.getByText('Ready to save').waitFor();
}
```

## Cross-check a saved record

A fresh tab can still load a stale value from local storage. If you have a
read-only Playwright helper, export `read(request, url)` from the same driver.
For a single profile at `/profile`, this can be the whole addition.

```js
export async function read(request, url) {
  return request.get(new URL('/profile', url).href);
}
```

The request context shares the browser's cookies. The URL is the editor URL.
Return a successful Playwright APIResponse with a JSON object or the object
itself. Use the exact top-level keys sent by the save request. When the body
is [unavailable](#when-a-request-body-is-missing), use the response keys instead.
Values must be strings or finite numbers, compared as strings. For nested data,
return a flat object from your helper. Check the record ID and application
errors yourself. Never write or reuse a cached result in this function.

Stateprint reads before the demonstration. A failed read stops the driver
before it edits. Stateprint only learns the field keys during the save,
so a stale starting value can be caught **after one real save**. It checks
both the original and saved values, then checks again before each reset
and on fresh reads during replay. If the values disagree,
it stops with `inconclusive` and does not generate a regression. A failed read
or an eight-second timeout gives `READ_FAILED`. Missing or unsupported fields
give `READ_FIELD_MISMATCH`. JSON includes `readSource: "helper"` when enabled.
Generated tests import the same helper. Keep the driver with the test.
Use `.mjs` for an ES module driver. If you type-check the generated file
with strict TypeScript settings, enable `allowJs` in your test project or
provide declarations for the driver. Tests that import helpers from an
`.mjs` driver need a module setting that supports dynamic imports, such as
`NodeNext` or `ESNext`.

## Check what is left

Stateprint **does not restore the record**, because a restoring save could
overwrite a change made by someone else. It reopens the editor so the app can
initialize the session, then reads from the helper if supplied or from the
editor otherwise. It lists each field as

- `original`, the value before your demonstration
- `demonstrated`, the value you saved
- `changed`, any other value

With `--json` the same states are in `left`, in the order you edited the
fields. `null` means Stateprint could not read them. This includes a failed or
cancelled demonstration, which may already have saved. Only the two recorded
fields are checked, so reset the fixture if a save also changes derived data.

If either field holds an unknown value before a scenario, the run stops with
`Unexpected starting values.` and leaves it alone. A change made by someone
else **during** a scenario can still be overwritten. Ctrl+C during the run
stops further saves before this check. After an `inconclusive`, `conflict`, `rejected` or
`interrupted` run, a save already sent can still finish later, so the listed
states may be out of date. Interrupting the final read can leave `left` as
`null`. Stateprint does not retry that read.

## Read the result

For `--check-save`, see [the effect report](#read-the-effect-report) instead.

Each scenario starts with the two demonstrated values. Stateprint resets
them between cases and edits one field per tab back to its previous value.
In the control, the second tab opens after the first save. In the stale
case both tabs open before either save. Fresh editors check the result.
Use [the reverse order](#start-with-the-other-save-order) to start with the other field.
The browser reads are evidence of visible state, not an independent database
check. Background sync, caching or a different record at the same URL can
invalidate the comparison.

- Exit 0 means both orders preserved both edits. In [draft mode](#draft-a-verification-helper)
  it means only that the helper was written. No edit orders ran.
- Exit 3 means a stale save reverted the first change after its control
  passed. If the final values after the second save differ from the expected
  pair, the recorder waits 250 ms and reopens the editor to confirm the mismatch.
  A loss that appears during confirmation also needs another matching read.
  A recovery after the final check can still look like an overwrite.
- Exit 2 stops the comparison. With `--json`, a single matching write
  rejected with HTTP 409 or 412 returns `status: "conflict"`, `httpStatus`
  and the current `stage`. The `phase` identifies the rejected write as
  `demonstration`, `reset`, `first-save` or `second-save`. Check the retained
  data and the app's policy. A rejection alone cannot prove that both
  edits survived. A [confirmed HTTP 200 rejection](#identify-a-rejected-save-with-http-200)
  returns `rejected`. Other incomplete runs return `inconclusive` or `cancelled`.
  None generates a regression.
- Exit 130 means you interrupted the run. The status is `interrupted`.
- Exit 1 indicates a CLI error. If writing the spec fails after a confirmed
  overwrite, JSON can still report `possible-overwrite` with `written: false`.
  A draft file creation failure after the demonstration reports
  `status: "inconclusive"`, `stage: "draft"` and `written: false`.

The recorder closes both editing tabs and checks
the result again in a fresh tab, including the read helper if supplied.
This applies to preserved edits and apparent overwrites in both orders.
A mismatch stops replay before the next reset. The CLI checks the starting
pair against the previous result, even when each value is one it has seen
before. Standalone regressions have no previous scenario. If you chain
calls to `replay` yourself, its optional sixth argument is the expected
pair in field order, for example `['original', 'demonstrated']`.

Before reporting success or writing a regression, the CLI compares `left`
with the outcome of the last scenario. A missing or contradictory final
read returns exit 2 with `stage: "verify"`. In that case `results` includes
the first three scenarios and omits the last one because its outcome is
uncertain.
With a read helper, replay compares fresh editor values with storage after
closing the verification tab. At the end of each scenario, it waits 350 ms
by default after closing the last verification tab before reading storage.
The final check calls the helper before closing its tab and again after
the delay. This can catch a save on `pagehide` even if Playwright misses it.

If your app flushes edits later, increase that delay in milliseconds.

```sh
npx stateprint record http://localhost:3000/profile --run --helpers profile.mjs --settle-ms 1200
```

Use an integer from 350 to 10000. The generated spec keeps this setting.
When set, replay also waits after closing the setup tab before checking
the starting values for each scenario.
Without a read helper the option delays opening the last verification tab
of each scenario. It cannot see changes caused by closing that tab.
The delay does not extend the conflict retry window or retry a save.
Changes after the last read can still go unnoticed.

Some editors handle a conflict by retrying the change themselves. Stateprint
never sends a retry. With a [read helper](#cross-check-a-saved-record), it
can confirm that both edits survived one retry after a 409 or 412 on the
second stale save. The same frame must repeat the PUT or PATCH after the
conflict response, within the 350 ms observation window. The full URL,
content type and single-field JSON body must match exactly. The body must
use the compact format produced by `JSON.stringify`. Only a 2xx response
followed by both changes in the reopened editor and the independent read
counts as preserved. The scenario in `results` then includes `retriedAfter`
with the original status code. An unverified extra write stops the run.

Review the generated file before running it. Select one project and disable
retries and repeats. Omit `--project` if your config has no named projects.

```sh
npx playwright test tests/lost.spec.ts --project=chromium --workers=1 --retries=0 --repeat-each=1
```

Use the same disposable record and provide authentication and certificate
settings separately through Playwright. A reproduced overwrite fails with
`OVERWRITTEN`. If the app fixes the loss by rejecting stale writes with
409 or 412, record reports a conflict and the test still fails. Adapt the
test to assert the expected rejection and the retained data. No existing file is replaced.

### When a save returns HTTP 200 but a field differs

`FIRST_SAVE_MISMATCH` and `SECOND_SAVE_MISMATCH`
include a comparison from the check that stopped the run. For example,
a stale tab submits the second field and the app returns HTTP 200.
The first field has the expected value, but the second still holds the
value from the demonstration. Here is an excerpt from the JSON report.

```json
{
  "status": "inconclusive",
  "stage": "stale:first",
  "reason": "SECOND_SAVE_MISMATCH",
  "mismatch": {
    "save": 2,
    "httpStatus": 200,
    "expected": ["original", "original"],
    "observed": ["original", "demonstrated"]
  }
}
```

`save` counts the two saves within this scenario. It excludes the
demonstration and any reset. Both arrays follow the order you edited the
fields, even when Stateprint saves them in reverse order. The HTTP status
belongs to the write, before any redirect. The separate `left` check runs
later and may differ or be `null`.

If the field saved first reverts even in the sequential control (`serial:*`),
the reason is `OVERWRITTEN` with the same comparison. Check that saving
one field leaves the other intact before testing two open tabs.

Check the response for validation or conflict messages and verify the
record in storage. A delayed save or a transformed value can also explain
a mismatch. Stateprint exits with code 2 and `inconclusive`. It does not
retry the save or generate a regression.

### Identify a rejected save with HTTP 200

Some apps send a validation error with HTTP 200.
Export `isRejected` alongside a [read helper](#cross-check-a-saved-record)
in the driver or helper module. Check a signal specific to the failed
operation. For example, if your API returns an explicit error code:

```js
export async function isRejected(response) {
  const body = await response.json();
  return body.saved === false && body.code === 'stale_edit';
}
```

The hook receives the Playwright response to a stale tab's second save
for a single matched HTTP 200 write. It runs before the tab closes.
It does not run during the demonstration, resets, serial controls or
grouped writes. Keep it read-only. For HTML, check a specific alert in
the response. Searching the whole page for an error phrase can match
user content or an unrelated warning.

Stateprint requires both an explicit `true` and evidence that the first
edit survived while the second field stayed at its demonstrated value.
It checks fresh editors against storage, repeats the check after closing
both tabs and verifies `left` before reporting the rejection. A signal
alone cannot override a preserved edit or a confirmed overwrite. A
missing, failed or timed-out check leaves a mismatch inconclusive.
If both edits were observed together before the second disappeared,
Stateprint also leaves the mismatch inconclusive.

The CLI stops with exit 2, `status: "rejected"` and the original
`reason: "SECOND_SAVE_MISMATCH"`. It retains the field comparison,
doesn't print the response and writes no spec. This only describes the
two fields at the time of the check. Other side effects may have occurred.
The CLI stops at the first rejection, so the other order may be untested.
If an earlier order already exposed an overwrite, check `results` for
the completed scenarios even when the run ends with `rejected`.

For the replay API, pass `{ isRejected }` as the last argument after
`expectedStart` and catch `SaveRejected` from `stateprint/record`.
The hook is diagnostic and isn't embedded in a generated overwrite test.
It runs only after matching a write. If the recorder normally identifies
the fields in a response and the refusal omits them, the match can fail
before the hook runs. See the [NetBox example](field-notes.md#netbox).

## Share a replay result

Playwright's HTML report can include field values in Fill steps. To share a
summary, use this command in place of the run above.

```sh
npx playwright test tests/lost.spec.ts --project=chromium --workers=1 --retries=0 --repeat-each=1 --reporter=stateprint/summary
```

Share only the resulting `stateprint-report.html` in the working directory.
Move a previous report first. The reporter fails the run if it cannot create
a new file, even if the test has already saved changes. The table shows
each attempt, save order, retry number and Playwright status.
It recognizes exact overwrite and HTTP conflict messages from generated
tests. On `main` (unreleased), it also distinguishes first and second
save mismatches and suggests what to check. A mismatch alone does not
prove a lost update or a rejection. Unrecognized failures keep their
status without error details. The heading shows the overall Playwright
result, which can pass after a failed attempt if retries are enabled.
Other test names appear as “Other test”.

This reporter omits input values, paths, steps, attachments and logs. It
does not scrub the spec, terminal, traces or files from other reporters.
For local diagnostics, use `--reporter=list,stateprint/summary` on the
initial run. Rerunning the test repeats real saves.

## When a request body is missing

Chromium can hide the JSON body of a streamed request. If the request has a
positive `Content-Length` and the save returns the edited fields as top-level
JSON strings, provide a [read helper](#cross-check-a-saved-record).
Stateprint matches the two values in the successful response and verifies
them against both the fresh editor and the independent read. It reports
`matchedBy: "response"` in JSON. The regression still needs the helper.
An observable but mismatched request cannot use this fallback. If the first
save is rejected before a match is established, the result is inconclusive.
A 409 or 412 during replay of a matched endpoint reports a conflict.
Full page navigation can discard the response body before Chromium
exposes it. In that case the recorder stops without a verdict.

If a service worker handles the save, the default check stops. For an app
that also works without the worker, start a **new run on a reset fixture**
with `--block-service-workers`. This changes browser behavior. The JSON
report and generated test include the setting. The result only covers the
app with service workers blocked.

## Supported editors

Click a button whose name starts with Save, Update, Apply or Submit.
Do not click other buttons during the demonstration, including inputs
with `type="button"`. Use an [open helper](#edit-by-hand-with-existing-helpers) for setup.

The recorder can distinguish two Save buttons.
It keeps the clicked button's unique `data-testid` or a unique, simple
`id`, even if only one Save is visible. It skips identifiers that look
sensitive. To avoid common generated IDs, a button ID must start with
a letter and contain only ASCII letters, underscores and hyphens.

For example, give the lower button `id="save-bottom"` if both buttons
say Save. Use simple labels and **keep each identifier tied to one action**.
Reusing an identifier for a different Save with the same name can cause
the wrong click. The terminal preview and generated spec include the
selected identifier.

The recorder checks the selector and exact accessible name on the next
visit and before each click. It waits up to two seconds for a marked
button to appear. If no button with that name is visible until you edit, the check
runs after filling the fields. If another Save is already visible, the
marked button must also be present on the next visit.

The recorder checks that Playwright's button
has the same label it observed during the demonstration. It stops
if the labels disagree. This can happen when an icon contributes to the
accessible name. During replay it checks both field values
and the button again as the click reaches the page. If leaving a field
cancels an edit or changes the button label, Stateprint blocks the click.
The recorder can stop if the app replaces the button after it becomes
ready. It cannot undo writes triggered earlier, such as on blur or
mousedown. A matching label alone cannot tell whether the button still
performs the same action.

If each section has an Update button, edit two fields in
one `fieldset` and use its Update button. Without a usable button
identifier, the recorder uses that fieldset if
all three controls share a form and the same nearest fieldset. Its only
button must be a native submit button without a name, a `form` attribute
or submission overrides. The recorder checks these conditions again
before clicking. If the section's button appears only after editing,
buttons in other sections do not affect that check. Keep the action in
that section consistent across visits.

If **different forms** have identically named buttons, the recorder can
use the form containing both fields. The same restrictions on the single
submit button apply. The form must use `method="post"`. The submission
must be a native POST or, with a read helper, a form-encoded XHR POST to
the form action. For XHR, the app must cancel the submit event with the
recorded button as submitter. Replay checks the transport, destination,
identifiers and edited values before sending.
It stops if the fields and button no longer belong to the same form.

A standalone `span` can also trigger a save. It needs a visible
Save, Update, Apply or Submit label and a unique, stable ID containing one
of those words, such as `album-save`. Use a [read helper](#cross-check-a-saved-record).
The recorder accepts only a single form-encoded XHR POST with both fields
and a separate record identifier in its body. It checks the ID and
destination again before sending. A second write stops recording after
the demonstration. See the [album example](field-notes.md#piwigo).

For a POST navigation, demonstrate a native submit button with a stable
form destination. The submit event must reach the window with the
original submit button still attached and must not be cancelled. If the
app removes that button, changes its type or cancels submission and
calls `form.submit()` or `requestSubmit()`, use `concurrentEdit` with your
own save helper.
For new recordings of native form POSTs, replay checks the effective method,
origin and path before clicking, including button overrides. It also checks
for changes to the action during the click and at form submission.
With a read helper, the form action can include a stable query. Stateprint
stores a SHA-256 digest of the exact query, including parameter order.
A changed or missing query stops replay. The editor URL still cannot
include a query. Use `open` to navigate from a local starting page.

A toolbar can also submit a form through a temporary hidden submit input.
This requires one POST, a read helper, a separate Save button whose parent declares
a `task` such as `category.apply` or `category.save`, and a matching hidden
`task` in the form containing both edits. The demonstration must click
the unnamed submit input during the toolbar click. Replay checks the
toolbar action and the outgoing task. The recording includes the task name.

For a recorded native form POST, replay also checks the outgoing request
through Playwright routing just before the save click. It allows one
top-level POST matching the recorded origin, path and query.
If a script replaces that submission with a different POST, replay blocks
the intercepted request. Until the destination page opens, a cross-origin
write from the form tab also stops replay. For a scoped XHR, the guard
continues to block cross-origin writes even if a script navigates after saving.
Disable analytics that send requests on Save. The guard cannot tell those requests apart from a
scripted submission to another site. Loading an iframe with GET is fine.
Routing disables the HTTP cache. Replay stops if
a service worker controls the editor.

Stateprint compares identifier fields in the submitted form body, including
hidden controls. It recognizes names such as `id`, `project_id`, `userId`,
`profile[id]`, `userid`, `id[]`, `uuid` and `pk`. Adding, removing, reordering or changing
these entries stops replay. The recording contains a SHA-256 digest of
the selected name/value pairs. Treat it as sensitive. Replay checks the two
edited fields against their expected values for each save, even when
their names look like IDs. Other fields such
as rotating CSRF tokens are free to change unless their names also match.

If replay reports that submitted ID fields changed, check both the
record identity and any hidden fields that rotate on each visit or save.
For example, Drupal 11.5.1 issued a new `form_build_id` each time we
opened a Page from the content list. We verified the first save in
SQLite, but replay stopped before sending the next submission.
See [Drupal node edits](#replay-a-drupal-node-edit) for an opt-in check on `main`.
Use a separate Playwright test for other rotating IDs.

This guard applies to intercepted requests from the replaying form tab.
It does not protect the original demonstration, setup, other tabs,
redirect chains, requests rewritten by other route handlers or edits
recorded as JavaScript requests outside the scoped XHR case. Cookies and
application-specific keys may select another record even when the identifiers match. For those cases
use a save helper that checks the record identity before sending.

If buttons share a name and no identifier, fieldset or form
distinguishes them, the recorder stops. Give the intended button a
stable, non-sensitive `data-testid` or a simple `id`.

For each input or textarea the recorder uses the first unique selector
from `name`, `data-testid`, `placeholder`, `aria-label`, `id` and `data-name`.
If an editor generates a new ID each time, a unique `data-name` on the same
kind of control can replace the missing ID on the first reopen. When both
are candidates, the recorder waits for the named control. If the name
disappears, becomes ambiguous or points to a different control from the ID,
recording stops. Only the selected locator is saved. It must keep identifying
the same control throughout replay.
Stateprint checks labels and attributes for signs of sensitive data before
it picks a selector. It skips ambiguous markers such as a standalone
`CC` even on an email form. This check cannot identify every sensitive
field. Use synthetic values only.

It matches both values in one same-origin
POST, PUT or PATCH with top-level JSON strings, URL-encoded fields or a
multipart form without file uploads. For these forms, CRLF in submitted
and stored values compares equal to LF in the editor. Stateprint accepts
a successful response or a same-origin 302 or 303 followed by the
fresh editor check. For an HTTP 301 after a form POST, provide a
[read helper](#cross-check-a-saved-record). The browser must navigate
directly to a successful same-origin GET. A redirect alone cannot confirm
that the values were saved. Nested data, transformed values, autosaves, additional
controls and dynamic selectors can prevent a match. Except for a verified
conflict retry or a [verified group](#when-one-click-sends-multiple-writes),
additional same-origin writes on the demonstration tab or
any replay tab stop the check.
Monitoring starts after navigation and `open`. It
also covers the fresh tabs that check the demonstration and the final
state. These tabs close as soon as the read finishes. With a read helper,
the final storage check follows the configured delay. A write observed in either
tab or a storage change across the final close stops the comparison.
If the final read cannot be trusted, `left` is `null`. Calling `leftover`
directly throws in both cases. The check cannot prevent an outgoing
request or see writes during setup or inside an API helper.

Replay waits 350 ms after the response and watches open editors through the fresh
read. If that read matches, it checks again after 250 ms. Writes delayed
beyond observation can still escape detection.

If recording stops, check the record before trying again. An early write
can come from autosave or a background task. If no HTTP write was observed,
check whether the editor uses a different origin, sends a WebSocket
message or saves after a delay.

## Check a compound save once

Use `--check-save` when one edit changes multiple
parts of a record through separate requests. For example, renaming an
album and moving it can issue two POSTs. Replaying the edit may skip
the move because the parent has already changed. This mode opens the
editor once and calls `edit` once. It never resets, replays or writes a spec.

If you only need to compare fields after an action, use
[`stateprint.verify`](../README.md#check-a-save). Use this command when
you also want to see which request went with each change.

```sh
npx stateprint record http://localhost:3000/albums/3 --run --driver album.mjs --check-save --json
```

Here is a driver for a local editor with two JSON endpoints. Adapt the
selectors and routing to your app. The read endpoint must return the
stored record, including its ID, without using the editor's local cache.

```js
// album.mjs
export function read(request, url) {
  return request.get(new URL('/api/albums/3', url).href);
}

export async function edit(page) {
  await page.getByLabel('Name').fill('Trips');
  await page.getByLabel('Description').fill('Spring');
  await page.getByLabel('Parent').selectOption('7');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('status').waitFor();
}

export const saveCheck = {
  id: 3,
  effects: {
    details: { name: 'Trips', description: 'Spring' },
    move: { parent: 7 },
  },
  identify(request) {
    if (request.method() !== 'POST') return;
    const url = new URL(request.url());
    if (url.search) return;
    if (url.pathname === '/api/albums/3/details') return 'details';
    if (url.pathname === '/api/albums/3/move') return 'move';
  },
};
```

An effect groups the fields one request should change. Supply two or
more groups, each with at least one pending change. Field names must be
unique across groups. Values are compared exactly, including types. Use
strings, finite numbers, booleans or null. The top-level `id` returned by
`read` must match the configured nonempty string or safe integer on every
read. Project nested results to a flat row in the read helper.

- `open(page)` is optional and runs before monitoring. Wait for setup to
  finish there. Have `edit` wait for the entire attempt, including the error
  path. If a helper throws, Stateprint cannot establish the result.
- For each POST, PUT, PATCH or DELETE, return the matching effect name
  from `identify`. Check the record ID in the path or body. Return `null`
  only for a known unrelated operation such as a read-only lookup sent
  as POST. Leave unknown requests unmatched. Use a dedicated context.
  Only same-origin requests from the main frame are supported.
- Keep replay options (`verifyWrites`, `beforeSave`, `backgroundForm`,
  `drupalNodeId`, `isRejected`) out of this module. You can re-export the same `edit`,
  `open` and `read` from another driver. Do not use `--write`, `--resume`
  or either recording or draft output flag here.
- The recorder compares two reads before editing, reads again after the
  attempt and repeats the check after closing the page. It waits at
  least 350 ms after editing, after collecting responses and after closing.
  It allows at least 1.5 seconds for missing requests to appear. Increase
  `--settle-ms` for delayed saves. No finite wait rules out a later change.

### Read the effect report

If the details were saved and the move was refused, the result can be:

```json
{
  "status": "partial-save",
  "effects": [
    { "status": "saved", "httpStatus": 200, "fields": ["saved", "saved"] },
    { "status": "not-saved", "httpStatus": 403, "fields": ["unchanged"] }
  ]
}
```

Effects and fields follow JavaScript object key order in the configuration,
regardless of network order. Reports omit field values and response bodies.
A request that failed without a response has a null HTTP status.
If no request matched, Stateprint returns `NO_MATCHING_WRITE`. If some
matched, it checks storage again. A failed read, changed record ID or
unstable result takes precedence over `MISSING_WRITE` and suppresses
field observations.
HTTP success alone says nothing about which values persisted.

| Status | Exit | Observed result |
| --- | --- | --- |
| `saved` | 0 | All pending changes reached their expected values. |
| `partial-save` | 3 | Some changed as expected and others stayed at their starting values. |
| `not-saved` | 3 | None of the pending changes persisted. |
| `inconclusive` | 2 | The evidence was insufficient or inconsistent. Check storage before retrying. |
| `interrupted` | 130 | Ctrl+C stopped the check. A pending save may still finish. |

An inconclusive report includes `reason` and `editStarted`. If
`editStarted` is true, inspect the record before retrying, including
after `EDIT_FAILED`. An interrupt during `check-save` also reports
`editStarted`. A false value means Stateprint did not call
`edit`. It cannot undo changes made by your setup or read helper.

For `MISSING_WRITE` and `UNEXPECTED_CHANGE`, the development version also
returns `evidence` when at least one request matched and two final reads
agreed. For example, a server can store a post even if the response is
lost and the editor never sends the metadata request:

```text
Inconclusive: MISSING_WRITE
Stored fields after the edit (cause unconfirmed):
  Effect 1 (no response): target, target
  Effect 2 (request not observed): initial, initial
```

Each entry has `request` (`observed` or `not-observed`), `httpStatus`
and `fields`. A field can match its target (`target`), retain its original
value (`initial`), match both (`already-matched`) or match neither (`other`).
For example, a server may trim trailing spaces. These observations cannot
establish which request changed a field. The exit code stays 2.

A field already at its target is marked `already-matched` and contributes
no evidence of a save. Unexpected values, an ID mismatch, duplicate or
unknown writes, or a change with no corresponding request prevent a
definitive result. Only the fields listed in the driver are checked.
These results describe stored changes, not the reason a request failed.

In a Playwright test, import `checkSave` from `stateprint/record` and
call `await checkSave(context, url, driver, settleMs)` with the same driver
module. Assert on the returned status. The optional fourth argument is in
milliseconds. [See three examples with real editors](field-notes.md#one-click-two-requests).

## When one click sends multiple writes

A button can save preferences first and profile details second. Even when
only the second request includes both edited values, the first can overwrite
a preference changed in another tab.

The recorder reports the order of writes on the
demonstration tab. For example, a form might submit once and the next
page might send another request.

```text
Observed 2 writes (POST after click, POST after navigation).
```

The summary lists up to four methods. The timing is relative to the first
recorded button click and the first main-frame navigation after it.
Navigation includes URL changes within the same document. A request
before the click can indicate autosave. A later request could come from
the destination page. Check both in Playwright before deciding
what the save should cover. Timing alone cannot establish the cause.

When the recorder can compare two request bodies during the demonstration
and only one matches both values, the error gives its position and method.
Only top-level strings are compared. The recorder does not decode JSON
embedded in a string. Hidden bodies, redirects and unsupported formats
can prevent the comparison. Have the driver wait for the entire save so
a late request doesn't escape observation.

By default the match only describes the submitted data. The recorder stops without
replaying either request or writing a regression.

### Separate a background form from a save

A driver or helper module can export `backgroundForm` alongside
`read`. Use this only after you have verified that the matching request
cannot edit either field or perform part of the save.

```js
export const backgroundForm = {
  path: '/locks',
  fields: { action: 'heartbeat', id: '42', tick: /[0-9]+/ },
};
```

Only same-origin main-frame fetch or XHR POSTs to that exact path without
a query qualify. The body must be URL-encoded and match the entire field
set without duplicates. Give `action` a fixed string. Other values can be
strings or regular expressions matching the whole value. Global and
sticky expressions are rejected. Keep the path separate from every save
request. Never include credentials or actual nonce values in your driver.

Matching requests still reach the server. Stateprint counts them under
`backgroundWrites` in CLI JSON and excludes them from the recorded group.
It does not verify their responses or infer their effect. Unknown writes
still interrupt the check. The recording binds the rule by digest. Keep
the export for resume and for the generated spec. An overly broad rule
can hide an application write. See the [WordPress example](field-notes.md#wordpress).

### Check hidden IDs before saving

With Stateprint 0.6.0 or later, check whether reopening a form changes an ID that
replay would compare. For example, a Drupal page editor issued a new
`form_build_id` on each visit. Recording the edit saved the page once,
then replay stopped at the identity check.

```sh
npx stateprint record http://localhost:8080/admin/content --run --helpers edit.mjs --storage-state login.json --inspect-form '.node-page-edit-form' --json
```

Use an `open` helper that selects the same disposable record and waits
for dynamic fields. Stateprint waits for DOMContentLoaded after the helper
returns. For a Drupal page with node ID 1, put
this in `edit.mjs`.

```js
export async function open(page) {
  await page.locator('a[href*="/node/1/edit"]').first().click();
  await page.locator('input[name="title[0][value]"]').waitFor();
}
```

Stateprint opens two fresh pages in the same browser context, running
`open` on each. It never calls `edit` or `read` or submits the form.
The app and your helper can still make writes. Use a CSS selector that
matches exactly one form in the main document on both visits.

```json
{"status":"observed","hiddenIds":"changed","counts":[2,2]}
```

- `changed` (exit 3) means the names, values or order differed, even if
  the counts agree. Check that both visits reached the same record.
  If an ID rotates, use a separate save check or a custom Playwright
  test. For Drupal, see [node edits](#replay-a-drupal-node-edit).
- `unchanged` or `none` (exit 0) only describes those visits. For
  example, MediaWiki kept both revision IDs on reopen and changed
  them after a save. A script can also change the submitted fields.
- `inconclusive` (exit 2) means the inspection could not finish.
  Check the selector, login and readiness of the editor.

The report counts enabled, named hidden inputs associated with the form
that match replay's ID naming rules. It omits their names and values.
A submitted form can include other IDs such as a read-only text input.
Replay compares IDs for native form submissions and certain form-scoped
XHR saves. A fetch request or JSON save can ignore these fields.
Exit 3 here reports a
change on reopen, not lost data. Interrupting the inspection exits 130.

In a test, use `await inspectForm(context, url, selector, { open })`
from `stateprint/record` for the same `hiddenIds` and `counts` fields.
The function throws if it cannot inspect both forms.

### Replay a Drupal node edit

On `main` (unreleased), you can pin a single Drupal node by number.
If your driver already exports `open`, `edit` and a `read` helper that
independently reads node 1, add this export to the same module.

```js
export const drupalNodeId = 1;
```

Open the canonical `/node/1/edit` page. A destination query is fine if
it stays the same. The form must submit a single native POST to that
page. Stateprint checks the editor's own `form_build_id` against the
outgoing submission on replay. The build ID may differ across visits.
The form type and other recognized IDs must still match the recording.
Stateprint leaves the form and the request untouched.

Use the same number when resuming a recording. The generated test
imports it from your helper. For the API, pass `{ drupalNodeId: 1 }`
as the last argument to both `capture` and `replay`. The option requires
a read helper and does not support grouped writes or AJAX saves.
The demonstration still makes a real edit. Use disposable content.

On Drupal 11.5.1, editing the title and URL alias in sequence preserved
both changes. In two stale tabs the second save returned HTTP 200 with
a conflict message. Use [isRejected](#identify-a-rejected-save-with-http-200)
to check the message in your site's language alongside the stored values.
The CLI stops at the first confirmed rejection.

### Start with the other save order

On `main` (unreleased), use `--reverse` to start with the second recorded
field. Each direction still runs its serial control before the stale edit.
A rejection or inconclusive result still stops the run. This works for
any supported editor.

If you saved a recording before replay, [check both fields](#inspect-a-saved-recording),
inspect the side effects and
restore **both demonstrated values** before trying the other order.

```sh
npx stateprint record "$EDITOR_URL" --run --driver edit.mjs --resume run.json --reverse --json
```

The command reuses the edit. It does not repeat the demonstration.
Use the same browser options as the original run. Omit `--reverse` when
inspecting an editor, checking one save, drafting or saving a recording.

### Inspect background requests before editing

Use Stateprint 0.6.0 or later with a disposable editor and a trusted opener.
This separate check runs headless. It opens the page, calls the optional
`open(page)` helper, observes the context for the specified number of
milliseconds (1–60000) and closes the editor. It never calls `edit` or
`read`. Loading the app can still cause writes, including a lock renewal.

```sh
npx stateprint record "$EDITOR_URL" --run --helpers edit.mjs --storage-state login.json --inspect-background 12000 --json
```

`writes` counts POST, PUT, PATCH and DELETE requests after opening, including
other origins and frames. It excludes navigation and setup traffic before
observation begins. A new document or changed URL stops the check. Exit 0 means observation completed. It says nothing
about persistence. Zero writes can mean the window was too short.

Pass a loopback URL without a query or fragment, such as
`http://localhost:8080/wp-admin/`. Open the WordPress post from
`edit.mjs` with your own post ID and authenticated browser state:

```js
export async function open(page) {
  await page.goto(new URL('/wp-admin/post.php?post=1&action=edit', page.url()).href);
  await page.locator('textarea.editor-post-text-editor').waitFor();
}
```

In the [WordPress code editor](field-notes.md#wordpress), the result might be

```json
{"status":"observed","writes":1,"candidate":"wordpressPostLock"}
```

This is the only built-in suggestion. It requires the standard
`/wp-admin/post.php?action=edit&post=…` editor and every observed write
must match the same post's seven-field lock refresh. Any other request
shape gives `candidate: null`. No request is automatically excluded.
Review the full payload and confirm the refresh cannot save edits before
adding this to the module that exports your independent `read` helper:

```js
import { wordpressPostLock } from 'stateprint/record';

export const backgroundForm = wordpressPostLock('1');
```

Use your own post ID. This preset is for WordPress at the origin root,
the post editor and a 10-second heartbeat. See the [exact match
rules](field-notes.md#wordpress). For other apps, supply your own
`backgroundForm`. Run the inspection again with that export to see
`matched`, the number of observed writes matching your rule, instead
of a suggestion. For each unmatched write, `mismatches` counts the first
difference by category. Check the HTTP `method`, exact `destination`,
request `source` (frame, redirect or transport), form `body` (encoding
and size), `fields` (count, missing or duplicated names) or a `value`.
An inaccessible request is `unavailable`. The report omits URLs, names
and payloads. A match does not establish that exclusion is safe.

In a test, use `inspectBackground(context, url, 12000, { open, backgroundForm })`
from `stateprint/record` with a dedicated browser context. It returns the
same counts and candidate without the CLI status. Use a separate run for
recording. Writes outside the observation window remain untested.

### Resume after one demonstration

Use this when you need time to review a group
of writes. Keep the disposable fixture isolated between commands. Use a
driver with `edit` and a read-only [storage check](#cross-check-a-saved-record)
but no `verifyWrites`. For a manual edit, use `--helpers` instead.

```sh
npx stateprint record http://localhost:3000/profile --run --driver edit.mjs \
  --draft-writes checks.mjs --save-recording edit.json
```

This saves once and stops. **Do not reset the record.** Check the
[generated plan](#draft-a-verification-helper), including the target
record and the effect of every request. In this version of the draft,
replace `undefined` in `reviewWrites(plan, undefined)` with a function.
For example, if a profile update also saves preferences, import your own
`readPreferences` and use a check like this in `checks.mjs`:

```js
export const verifyWrites = reviewWrites(plan, async (responses, primary) => {
  const profile = responses[primary].request().postDataJSON();
  return profile.id === 42 && (await readPreferences(42)).theme === 'dark';
});
```

In `edit.mjs`, add `export { verifyWrites } from './checks.mjs';` without
wrapping it. Keep the same `read`, `open` and `beforeSave` helpers.
Check identity and any required starting conditions in `read` too.
The CLI checks that the draft matches and has a callback before launching
Chromium. The callback itself runs **after** each group of requests.
It must return `true` for the group to pass.

```sh
npx stateprint record http://localhost:3000/profile --run --driver edit.mjs \
  --resume edit.json --write tests/lost.spec.ts
```

Resume skips `edit`. Use the same URL, login, service worker and HTTPS
settings. Supply storage state again if needed. The recording retains the
settle delay. Before the first replay save, the editor and storage must
still show both demonstrated values. This does not detect a different
record with identical values or an unrelated change. A failed or completed
run can leave the data changed. This is not a checkpoint between scenarios.

If a callback fails, a write may already have succeeded. Wait for any
pending requests, inspect storage and all side effects, then fix the
check. Only retry after restoring the whole fixture to its state **after
the demonstration**. If you cannot verify that state, start over on a
fresh fixture. A changing token in a companion request can invalidate
the plan even when the application accepted the save.

Keep the new JSON file private and out of version control. It contains the
editor URL, write path, selectors, button label, field names and **both sets of values**
in plain text. It can also include sensitive request and form identity hashes.
Use only your own trusted local recordings. The checksum
detects accidental edits, not forgery. Keep both helper modules for the
generated test and delete the recording when done. The test embeds the
recorded values and does not read this file.

For a single request, omit `--draft-writes` and skip the helper review.
Prefer a single ordinary run unless you need to pause. With `--json`,
saving reports `recordingWritten: true` and status `recorded` (single)
or `drafted` (group). A resumed comparison reports `resumed: true`.

### Inspect a saved recording

On `main` (unreleased), compare the editor and storage before resuming.
Use the same trusted recording, editor URL, browser settings, `open` and
`read` as before. You can pass the original `--driver` or `--helpers`.
Stateprint opens a fresh page and reads both fields. It does not call
`edit`, `beforeSave` or `verifyWrites`, click Save or reset the record.
Page loads and helper code can still cause writes. Inspection watches
same-origin POST, PUT, PATCH and DELETE requests from the page starting
before navigation. An unexpected write during setup also stops this check.
Use a saved login instead of signing in through `open`. Inspection uses
the recorded settle delay. If supplied, `--settle-ms` must match it.

```sh
npx stateprint record http://localhost:3000/profile --run --driver edit.mjs --inspect-recording edit.json --json
```

For example, after a rejected second save, one field may have returned
to its original value. The editor and storage agree, but resuming expects
both demonstrated values.

```json
{"status":"observed","editor":["demonstrated","original"],"stored":["demonstrated","original"],"agree":[true,true]}
```

The arrays follow the recorded field order. `changed` means a value matches
neither recorded state. Two different values can both be `changed`.
`agree` compares the actual values. The report omits field names and values.

- Exit 0 means both sources show both demonstrated values.
- Exit 3 means at least one field differs from its demonstrated value.
- Exit 2 means the inspection was inconclusive. For example, Stateprint
  stops if storage changes between the first read and the check after
  closing the editor. An interrupt exits 130.

Check record identity and any other effects separately. Inspection
cannot tell whether replay will succeed. It does not review a draft
or replace the checks on resume. For an in-memory recording, use
`await inspectRecording(context, recording, read, { open })` from
`stateprint/record`. Supply the same `backgroundForm` and `drupalNodeId`
options if present. The function returns `editor`, `stored` and `agree`
or throws if it cannot inspect the recording.

### Draft a verification helper

Start with a driver that exports `edit` and
[`read`](#cross-check-a-saved-record), without `verifyWrites`. Use the same
disposable fixture you plan to replay. For a manual demonstration, use
`--helpers` with `read` instead of `--driver`.

```sh
npx stateprint record http://localhost:3000/profile --run --driver edit.mjs --draft-writes checks.mjs
```

This performs **one real save** and checks the resulting values against a
fresh editor and storage. It leaves the changes in place. It never replays
a scenario or writes a regression. Choose a new `.mjs` file and omit
`--write`. On success, `--json` reports `status: "drafted"` and
`reviewRequired: true`. A single write, an ambiguous group or an
unconfirmed save leaves no draft.

Open the file and compare each step with the requests you saw. The plan
pins the primary index, request order, method, status, origin, path,
query, request and response media types, resource type and companion
bodies. Signatures are hashes. They can change across sessions and are
sensitive. The primary body can change between edits. Check the target
ID yourself. A signature cannot tell whether the initial save was correct.

If the primary JSON response uses `status` for a domain value, add
`--expect-status publish` to the draft command. Supply the expected string
explicitly. It must start with a letter and contain at most 64 ASCII
letters, digits, underscores or hyphens. The draft stores a digest and
requires an exact match on every primary response. A missing status,
non-JSON body, changed value or separate error indicator stops the check.
Omit this option on resume. The status alone cannot confirm a save.

For JSON responses the draft also checks observed top-level `ok`,
`success`, `value`, `result` and `status` fields. Except for that explicit status, only `true`, `"ok"` and
`"success"` are accepted for those fields. A nonempty `error`, `errors`,
`failed` or `failure` indicator stops drafting. Empty arrays and objects
are allowed. An empty `signals` list means there is no inferred
application-level success check. Inspect custom error fields, nested
data and non-JSON responses yourself.

The JSON check expects an object and skips HTTP 204. It stops if the
declared body exceeds 262144 bytes or the decoded text exceeds 262144
characters. A form navigation can discard a previous JSON response
before Playwright reads it. In that case check the reported write number
and provide a manual helper that verifies the effect in storage.

### Run a draft without a saved recording

Skip this section if you used `--save-recording`. Follow the [resume instructions](#resume-after-one-demonstration) instead.

The generated function returns `false` until you replace its **last**
return with an independent check. For a profile save that also writes
preferences, you might import your own `readPreferences` and finish with
the following lines.

```js
const profile = responses[primary].request().postDataJSON();
return profile.id === 42 && (await readPreferences(42)).theme === 'dark';
```

Re-export the reviewed helper in `edit.mjs`.

```js
export { verifyWrites } from './checks.mjs';
```

Reset the entire fixture, including generated fields, and run the ordinary comparison. Keep both modules
with any regression. Even an unedited helper runs after the demonstration
has already sent its requests.

```sh
npx stateprint record http://localhost:3000/profile --run --driver edit.mjs --write tests/lost.spec.ts
```

### Verify a group of writes

If you know what every request should do, add
`verifyWrites` alongside [`read`](#cross-check-a-saved-record) in your driver
or helper module. The app still makes all requests with one click.
Stateprint never sends a selected request in isolation.

For example, a preferences request might precede the profile update.
Check application-level errors and the effect of the first request too.
Here `readPreferences` is your own independent storage check.

```js
export async function verifyWrites(responses, primary) {
  if (responses.length !== 2 || primary !== 1) return false;
  const [preferences, profile] = responses;
  if (new URL(preferences.url()).pathname !== '/preferences') return false;
  if (new URL(profile.url()).pathname !== '/profile') return false;
  return (await preferences.json()).ok === true &&
    (await profile.json()).ok === true &&
    (await readPreferences()).theme === 'dark';
}
```

The helper receives Playwright responses in **request order** and the
zero-based index of the request containing both demonstrated values.
It must return `true` within the eight-second group check. A missing
response, rejection or exception stops the run. A 409 or 412 on the
matched primary request in a complete group reports a conflict. The
helper only runs for accepted responses. Generated tests reuse
the helpers on every save. The JSON report includes `writesPerSave`.

- Use two to four same-origin writes from the main frame. Exactly one
  request must carry both edits. Each companion must be a successful
  fetch or XHR with JSON or URL-encoded top-level strings, or a plain
  multipart form with distinct text fields. Multipart companions are
  limited to 256 KiB. Files, extra part headers and repeated names stop
  recording. The multipart boundary can change between requests.
  Fetch and XHR responses in a group must be 2xx with one exception.
  A multipart companion can return a 302 followed by a same-origin GET
  with HTTP 200 and HTML content. Stateprint checks only the landing
  response headers. A successful redirect can still lead to an error
  or login page. Verify the destination and stored side effects in your
  helper. Replay compares a digest of the multipart response statuses
  and redirect URLs with the demonstration, even for handwritten checks.
  Companion keys and values must not overlap the two edits. Split updates,
  retries and ambiguous groups stop the check.
- Disable external analytics. Replay blocks cross-origin writes from the
  saving tab during a group, including after a fetch-based save. A native
  form can load a new page whose own requests fall outside this check.
- Replay compares the order, method, path, query, media type and resource
  type, plus each companion's request body (except multipart boundaries).
  Changing timestamps or rotating tokens in those values can stop replay. The spec contains
  SHA-256 digests of this information. Treat it as sensitive.
- A native form may submit after a script clicks the same button again
  with the same two edits. Navigation can make earlier response bodies
  unreadable. Verify those effects in storage.
- Verification happens after real writes. A rejected group can leave
  partial changes behind. Only the two recorded fields are checked for
  lost edits. Use [concurrentEdit](concurrent-edit.md#when-one-button-sends-two-requests)
  to test independent changes to other records or fields.
