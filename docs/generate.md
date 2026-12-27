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

## What's supported

- A .spec.ts, .test.ts, .spec.js or .test.js file with a literal
  `test('title', async ({ page }) => { ... })` and Playwright's `expect`.
  Use `--title` to pick a unique title in files with multiple tests.
- Exactly two adjacent, awaited text fills, each using a direct page
  locator, a simple local locator constant, or `page.fill(selector, value)`.
  Use literal strings or local string constants.
- One awaited page-based click immediately after the fills. The button
  expression must contain save, update, apply or submit. Use `--save` with
  a case-sensitive locator substring for a different button.
- A stable URL that reopens the same editor in another tab in the same
  browser context. Authentication and routing must work in every tab.
- An optional `--cleanup` helper called once after the click. The command
  copies that awaited call into a finally block. Keep its inputs available
  before the fills. Prefer teardown in fixtures.

The generated spec retains setup and adds an independent preservation
expectation. It omits the original post-save checks and other tests
recognized as direct test calls. It can retain top-level code and hooks.
Run the original spec as well. Review any nonstandard runner aliases.

Creation flows, dialogs, autosave, chained confirmations, custom page
objects, per-page mocks and multi-step editors are outside the supported
pattern. Some unsupported inputs can still match syntactically. Use
[explicit assertions](guide.md) when an action requires special handling.

## Read the results

For each field order, the serial control opens the second editor after
the first save. The stale case opens it beforehand. The check reads fresh
tabs after both writes. These are observations of the UI in a shared
browser context. Verify persistence separately if caching matters.

Only investigate a possible overwrite when the serial control passes,
the second save is visible and the final preservation assertion fails.
A reloaded editor, validation error, conflict warning, stale session or
timeout is inconclusive. Editors that render empty inputs before loading
values can also produce inconclusive failures. Some products intentionally use last-write-wins.
