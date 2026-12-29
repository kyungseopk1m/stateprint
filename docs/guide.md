# Stateprint guide

Start with the [Node example](../README.md#try-it-in-node) or run the
[two-tab Playwright tests](../examples/README.md#two-tabs-one-lost-edit).
The Playwright snippets below assume an existing test with a `page` fixture
and a configured `baseURL`. Adapt the routes, controls and error checks to
your app. These examples treat any non-null `error` as a failed read.
TypeScript projects need TypeScript 5.4 or later. If you see “No overload
matches this call”, try a [typed check](#finding-type-errors).

## Check a save

Use `expect.saved` for the fields you intend to change. Choose what else to protect.

- `unchanged: '*'` checks every other field returned by `read()`. It catches
  values that changed, appeared or disappeared. Return a flat object and
  leave out fields that change on every save, such as `updatedAt`. Only the
  keys your reader returns are checked. For example, returning just
  `{ name, city }` means a change to `email` will go undetected.
- `unchanged: ['city']` protects just the fields you name. Use this if the
  response includes unrelated fields or nested data.
- Omit `unchanged` to check only `saved`. A saved field that already matched
  still has to keep its value.

Use a fresh read of the same record each time. The baseline is the server
value just before the action. Isolate your test data because other writers
can also change a field during the check.

Put at least one field in `saved`. Use strings, finite numbers, booleans, or
`null`. For optional values, use `nickname: row.nickname ?? null` if absence
means null in your API. An omitted key and a key containing `undefined`
are different. The latter is invalid even with `'*'`. Every explicitly named
field must exist on each read.

If your API returns integers outside JavaScript's safe range, ask for
strings on the wire. Once a JSON parser rounds a number, converting it to
a string cannot recover the lost digits.

The report lists field names in `matched`, `mismatched`, `alreadyMatched`
and `changed`. Stateprint keeps field values out of the report.

### Check two records in the same read

A bulk editor changes the category of products 1 and 2. Both titles must
survive. Two separate polls can pass even if the first product reverts
before the second changes. Read both products together and retry the
whole comparison.

Here `listProducts()` fetches a fresh snapshot of the two products in one
request, rejects API errors and returns rows with numeric IDs and string
fields. `saveCategories()` submits the edit and waits for completion.
Use the same import as in the [save example](../README.md#check-a-save).

```ts
await stateprint.verify({
  async read() {
    const rows = await listProducts();
    const first = rows.find(row => row.id === 1);
    const second = rows.find(row => row.id === 2);
    if (rows.length !== 2 || !first || !second) throw new Error('Expected products 1 and 2');
    return {
      firstTitle: first.title,
      secondTitle: second.title,
      firstCategory: first.category,
      secondCategory: second.category,
    };
  },
  action: saveCategories,
  expect: {
    saved: { firstCategory: 'green', secondCategory: 'green' },
    unchanged: '*',
  },
  timeoutMs: 2000,
});
```

Each retry reads both categories and both titles without repeating the
write. If both categories already match, Stateprint skips the write.
To check whether *each* product changed, assert the starting categories
in your setup.

A single response is only as consistent as the API behind it. If endpoints
return different revisions, fetching them with `Promise.all` cannot give you
a single snapshot. Use a shared revision or a server query that guarantees
a consistent read.

### Compare arrays and nested fields

Available since 0.3.0.

One tab adds a tag to a bookmark. Another still has the old list of tags.
Saving a new title from the older tab can drop the tag. Use
`compare: 'json'` with `read()` to check the array directly.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Rename bookmark',
  compare: 'json',
  async read() {
    const response = await page.request.get('/bookmarks/42');
    try {
      if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
      const item: { title: string; tags: string[]; error?: string } = await response.json();
      if (item.error != null) throw new Error('Read failed in the app');
      return { title: item.title, tags: item.tags };
    } finally {
      await response.dispose();
    }
  },
  async action() {
    await page.getByRole('button', { name: 'Save bookmark' }).click();
    await page.getByText('Bookmark saved', { exact: true }).waitFor();
  },
  expect: { saved: { title: 'Reading list' }, unchanged: '*' },
});
```

```text
StateprintError: Rename bookmark
Expected to stay unchanged: ["tags"]
Matched: ["title"]
```

Each top-level field is compared as a whole. To check a change to `tags`,
put the entire expected array in `saved`. Order and duplicates matter in
arrays. If order is irrelevant, return `[...tags].sort()` and use the same
ordering in `saved`. Object key order is ignored. Reports show only
top-level field names.

Use plain JSON data. Values such as dates must be converted explicitly.
Stateprint rejects cycles, sparse arrays and nested `undefined` values.
To support recursive interfaces, the type check stops after 16 levels.
The field itself counts as level one. An array inside an object property
shares a level with its items. Stateprint validates deeper values at runtime.
Without this option, compared fields must still be scalar.

## Check a bulk delete

A batch can return HTTP 201 even when one item failed. Supply a lookup that
returns one row per requested ID, including explicit absences such as
`{ id: 'alpha', present: false }`.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Delete selected documents',
  async lookup(ids) {
    const query = new URLSearchParams(ids.map(id => ['id', id]));
    const response = await page.request.get('/lookup?' + query);
    try {
      if (!response.ok()) throw new Error(`Lookup failed (${response.status()})`);
      const rows = await response.json();
      if (rows?.error != null || (Array.isArray(rows) && rows.some(row => row?.error != null))) {
        throw new Error('Read failed in the app');
      }
      return rows;
    } finally {
      await response.dispose();
    }
  },
  async action() {
    await page.getByRole('button', { name: 'Delete both documents' }).click();
    await page.getByText('Documents deleted', { exact: true }).waitFor();
  },
  expect: { removed: ['alpha', 'beta'] },
});
```

```text
StateprintError: Delete selected documents
Expected 2 deletions, observed 1.
Still present: ["beta"]
Removed: ["alpha"]
```

IDs must be unique, nonblank strings or safe integers. `1` and `"1"` are distinct.
Missing rows, unexpected IDs, duplicates and invalid `present` flags raise a
`TypeError`. The report lists the selected IDs in `removed` and `remaining`.

If you can fetch **every** ID, use `readAll: () => fetchAllIds()` in place of
`lookup`. A record can disappear from page one without being deleted. Never
treat an incomplete page or a failed request as an empty collection.

### Did the record disappear or move?

Archiving a document removes it from the inbox. The inbox count also drops
by one, so even a [counted list](#detect-incomplete-reads) can pass a deletion
check while the document still exists. A second read of the same inbox gives
the same answer. [Run the SQLite example](../examples/README.md#archived-or-deleted)
to compare both readers.

To check permanent deletion, look up the selected IDs across all folders,
including the archive. Only return `present: false` when the API confirms
absence. If the reader can't tell whether the document is missing or access
was denied, throw. Stateprint will stop checking. A failed initial read
prevents the click. A failed later read leaves the write unverified.

For a per-ID endpoint, map HTTP 404 to `present: false` only if your API
uses that status exclusively for missing records. Some APIs also return
[404 for denied access](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4).
A failed batch lookup is never an empty result.

Stateprint checks the IDs and booleans you return. Your reader must handle
the API's error format. For example, [GraphQL can return partial data and
errors together](https://graphql.org/learn/response/). A null field with an
error is insufficient evidence of deletion.

## Timing and failures

Playwright keeps [response bodies](https://playwright.dev/docs/api/class-apiresponse#api-response-dispose)
until the request context closes. The examples here call `dispose()` to free
them earlier, which helps with large lists or repeated reads.

The action runs once after the preconditions pass. Wait for your app's
completion signal inside `action`. Stateprint checks the result with one
fresh read. If writes take time to become visible, set `timeoutMs` to retry
a mismatch. Each retry checks the entire snapshot. The clock starts when
`action` finishes. Time spent reading counts toward `timeoutMs`. Set request
timeouts in your callbacks. A read that starts in time can finish later and
its result still counts.

Since 0.3.0, a retry must start before the deadline. Stateprint
waits `intervalMs` (default 100) after each mismatch. If there's too little
time for the delay or the timer resumes at or past the deadline, the check
fails with the last mismatch. For example, with `timeoutMs: 70` and the
default interval, only the first read runs. With `intervalMs: 20`, a retry
is possible if the first read takes less than 50 ms.

If a write can be rolled back, set `confirmAfterMs` to make one extra read
after the first match. For example, `timeoutMs: 2000, confirmAfterMs: 500`
retries mismatches for up to two seconds, then checks again half a second
after a match. This confirmation runs even if the retry deadline has passed.
A failed confirmation ends the check immediately. The report
includes `firstMatchAttempt` and describes the final read. Changes between or
after those reads can go undetected.

`verify` returns a report with `name` and `attempts` (reads after the action).
On a mismatch it throws a `StateprintError` with a `report` and a `code`.
Field names, record IDs and labels can appear in failure messages.
Keep sensitive data out of them.
Errors from your callbacks propagate unchanged.

Since 0.3.0, each list in `error.message` shows up to five
entries that fit in 200 UTF-16 code units of JSON. An ID is either shown
in full or skipped. For example, if one of 5,000 deletions failed, the
message might include

```text
Still present: [5000]
Removed: [1,2,3,4,5] (+4994 more)
Full lists in error.report.
```

Even a single very long ID can exceed the limit. Use `error.report` and
`error.missingBefore` for the complete lists. Logging the whole error object
can still print those arrays. Prefer `error.code` over matching message text.

In TypeScript, check `error instanceof StateprintError` first. Then use
`'changed' in error.report` for an update, `'created' in error.report` for
an import or `'remaining' in error.report` for a deletion. Since 0.3.0,
`'unexpectedlyAdded' in error.report` identifies a [membership check](#protect-a-tag-list).

| Code | What happened |
| --- | --- |
| `ALREADY_MATCHED` | All requested values were already set. Action skipped. |
| `MISSING_BEFORE` | A required ID was already absent. Action skipped. See `error.missingBefore`. |
| `NOT_SAVED` | None of the requested changes took effect. |
| `PARTIAL_SAVE` | Some changes took effect and at least one expected value is missing. |
| `UNEXPECTED_CHANGE` | A protected field changed. Check `report.mismatched` for other failures. |
| `NOT_REMOVED` | All selected records remain. |
| `PARTIAL_REMOVAL` | Some selected records remain. |

## Collection checks

Since 0.2.0, you can check which records an import created, protect existing
IDs during imports and deletions, and compare a list with the server's total.

### Check a batch import

A batch can return HTTP 201 even when the server rejects one document.
Use keys you know before the click, such as unique slugs. A display name
works only if the app enforces uniqueness. If the server assigns IDs, use
a unique reference you control. Without one, a name match cannot establish
which record was created.

This example reads a small collection from an endpoint that returns a
`count` and a `results` array.

```ts
import { stateprint, type CreationCheck, type IdSnapshot } from 'stateprint';

const batch: CreationCheck<string> = {
  name: 'Import documents',
  async readAll(): Promise<IdSnapshot<string>> {
    const response = await page.request.get('/documents');
    try {
      if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
      const { count, results, error } = await response.json();
      if (error != null) throw new Error('Read failed in the app');
      return { ids: results.map((doc: { slug: string }) => doc.slug), total: count };
    } finally {
      await response.dispose();
    }
  },
  async action() {
    await page.getByRole('button', { name: 'Import documents' }).click();
    await page.getByText('Import complete', { exact: true }).waitFor();
  },
  expect: { created: ['alpha', 'beta'], retained: '*' },
};

await stateprint.verify(batch);
```

```text
StateprintError: Import documents
Expected 2 creations, observed 1.
Still missing: ["beta"]
Created: ["alpha"]
```

Here `retained: '*'` also checks that every existing document is still
present. Omit it to check only the new IDs. The [SQLite example](../examples/README.md#catch-a-lost-row-in-sqlite)
shows why both new IDs can appear while an older row disappears.

Match the server's ID types exactly. If `readAll()` returns `[1]` and you ask
for `'1'`, the string key is absent and Stateprint will run the action.

If any key already exists, Stateprint skips the action. A successful check
requires every key to appear in the same read. For large collections, use
`lookup(ids)` with explicit presence results as in the [deletion example](#check-a-bulk-delete).

Use isolated test data. Stateprint cannot tell who wrote a record. Another
writer could create a target and make the check pass, or delete an unrelated
row and trigger `UNEXPECTED_REMOVAL` when you use `retained: '*'`.

### Finding type errors

If TypeScript says `readAll` should be `undefined`, check the IDs first.
For example, `removed: ['42']` cannot match a numeric ID. Declare a typed
variable before calling `verify`, as in the [import example](#check-a-batch-import).
With `RemovalCheck<number>`, TypeScript can point directly at `'42'`.
Use your app's ID type, including any literal union.

Import the type you need from `stateprint`. For example, use
`CreationCheck<Id>` for imports or `UpdateCheck<Profile>` for a flat
profile. Since 0.3.0, use `JsonUpdateCheck<Bookmark>` for
[JSON fields](#compare-arrays-and-nested-fields) and `MembershipCheck<Id>`
for [an unchanged collection](#protect-a-tag-list).

An explicit type keeps `retained: '*'` from widening to `string` when you
move a check into a variable. For an initially empty list, declare the ID
type, for example `let ids: number[] = []`.

### Detect incomplete reads

Suppose the first page shows one tag and the server reports two. Passing
just the first page to `readAll()` can hide an existing tag during creation
or leave it unprotected during deletion.

Return `{ ids, total }` as in the [import example](#check-a-batch-import)
to compare the number of unique IDs with the server's total for the same
collection. Fetch every page yourself or use `lookup(ids)`. Keep the same
return format on every read.

- A mismatch before the action throws a `TypeError` and skips the write.
- A mismatch after the action stops the check, including retries and
  confirmation. A write may already have happened.
- A plain array still works if your endpoint guarantees a complete list.

For example, a reader that returns one of two IDs fails before the write.

```text
TypeError: Count mismatch in readAll() before the action. Server total 2, received 1.
```

Use an independent total. Setting `total` to `ids.length` cannot catch
missing pages. A matching count cannot rule out stale or filtered results,
or changes made between page requests.

### Catch a delete that went too far

Deleting both selected rows can still be wrong if a third row disappears.
Use `expect: selection` in the [bulk delete](#check-a-bulk-delete) example.

```ts
const selection = { removed: ['alpha', 'beta'], retained: ['gamma'] };
```

Use `retained` with either `created` or `removed`. Each protected ID must be
distinct from the targets. An empty list or explicit `undefined` is invalid.

- With either reader, name the IDs to keep, for example
  `{ created: ['alpha'], retained: ['gamma'] }`. A lookup receives the
  targets first, then the protected IDs. Return one row for each.
- With a complete `readAll()`, use `retained: '*'` to protect every initial
  ID except the deletion targets. Unrelated new IDs are ignored.

If a protected ID is absent before the action, the check skips the write
with `MISSING_BEFORE`. For imports, see `report.alreadyPresent` for any
targets that also existed. After the action, a missing protected ID takes
precedence over a partial write. Inspect `report.unexpectedlyRemoved`
together with `report.missing` for imports or `report.remaining` for deletes.

The check compares membership only. Replacing a row under the same ID can
go undetected. If a write has already run, Stateprint cannot undo it.

| Code | What happened |
| --- | --- |
| `ALREADY_PRESENT` | Creation skipped. See `report.alreadyPresent`. |
| `NOT_CREATED` | All requested IDs are missing. |
| `PARTIAL_CREATION` | Some IDs appeared. See `report.created` and `report.missing`. |
| `UNEXPECTED_REMOVAL` | Protected IDs disappeared during an import or deletion. |
| `COLLECTION_CHANGED` | A [membership check](#protect-a-tag-list) found added or missing IDs. |

### Remove a tag from one of two records

Suppose records A and B both have the tag `blue`. You remove it from A.
The tag still exists, so checking a list of tag names cannot tell you
which record lost it. Choose an ID for the relationship you want to check.

| What should the test prove? | What to read and check |
| --- | --- |
| A lost blue and B kept it. | Use `lookup` with record IDs. Set `present` to whether the record has blue. Expect `{ removed: ['A'], retained: ['B'] }`. |
| No other tag assignment on A or B disappeared. | Return every assignment on those records from `readAll`. Use `JSON.stringify([recordId, tagId])` as the ID. Expect `{ removed: [JSON.stringify(['A', 'blue'])], retained: '*' }`. |
| The result must match the initial assignments minus A's blue tag exactly. | Compare sets in Playwright. Check that the target existed before removing it from the expected set. This catches unexpected additions too. |

The first check requires B to have blue before the action. The other two
start from whatever assignments they find. Check B explicitly there if
its initial tag matters.

With one GET per record, all three approaches need four GETs for a
successful run without retries or confirmation. If your setup guarantees
the starting state, two Playwright assertions after the action need only
two GETs.

### Protect a tag list

Available since 0.3.0.

Removing a tag from a bookmark should leave the account's list of tags
intact. In [linkding #1598](https://github.com/sissbruecker/linkding/issues/1598),
typing an unknown tag in the removal form could create it. Checking only
the edited bookmark misses that side effect.

In this example app, the removal form is ready to submit. The test account
has a single page of tags. Use stable, non-sensitive IDs for comparison.

```ts
import { stateprint } from 'stateprint';

await stateprint.verify({
  name: 'Keep the same tags',
  async readAll() {
    const response = await page.request.get('/tags');
    try {
      if (!response.ok()) throw new Error(`Read failed (${response.status()})`);
      const { count, results, error } = await response.json();
      if (error != null) throw new Error('Read failed in the app');
      return { ids: results.map((tag: { id: number }) => tag.id), total: count };
    } finally {
      await response.dispose();
    }
  },
  async action() {
    await page.getByRole('button', { name: 'Remove tags' }).click();
    await page.getByText('Bookmark updated', { exact: true }).waitFor();
  },
  expect: { unchanged: '*' },
});
```

```text
StateprintError: Keep the same tags
Added: [4]
```

Read the complete list before and after the action. A plain array can hide
a missing page. Include the [server total](#detect-incomplete-reads) to catch
incomplete reads. Order can change.
Even a swap that preserves the count fails with `COLLECTION_CHANGED`.
Use `'unexpectedlyAdded' in error.report` to access both
`unexpectedlyAdded` and `unexpectedlyRemoved`. Both arrays contain IDs.

An unchanged list alone can pass when the action does nothing. Wait for the
write to finish inside `action` and check the bookmark's own tags separately.
A matching first read ends the check even with `timeoutMs`. Use
[`confirmAfterMs`](#timing-and-failures) for one more read. Changes to the
contents of a tag under the same ID are invisible to this check.

### Upgrading from 0.3.0

Existing `verify` calls need no changes. For two editors, use
[`concurrentEdit`](concurrent-edit.md) with a fresh record per case.
The [recorder](record.md) and [explorer](explore.md) are opt-in.
Review any generated specs before running Playwright. Your normal test
patterns can pick them up on the next run.

### Upgrading from 0.2.0

Since 0.3.0, `verify` checks the object's own string keys. An unknown option
throws a `TypeError` before the first read or write. Version 0.2.0 silently
ignores it. Check the spelling of `confirmAfterMs` and put `unchanged` or
`retained` inside `expect`.

Pass only the check options to `verify`. TypeScript can miss extra keys
in variables, class instances and spreads. For a plain object with a test
case ID, remove that ID first.

```ts
const { caseId, ...check } = fixture;
await stateprint.verify(check);
```

Object spread skips methods on a class prototype. If your fixture is a
class instance, call its methods through the instance to preserve `this`.
Forward any options you rely on, such as the confirmation delay here.

```ts
await stateprint.verify({
  readAll: () => fixture.readAll(),
  action: () => fixture.action(),
  expect: fixture.expect,
  confirmAfterMs: fixture.confirmAfterMs,
});
```

Version 0.2.0 treats `unchanged: undefined` as if you omitted the option.
Since 0.3.0, this throws a `TypeError` before the first read, just like
`retained: undefined`. If your field list comes from a fixture, check that
it loaded. To check only the saved fields, omit `unchanged` or pass `[]`.

The new `MembershipReport` widens `StateprintError.report`. If a final
`else` used to mean deletion, check `'remaining' in error.report` explicitly.
Handle `COLLECTION_CHANGED` in exhaustive switches on `error.code`.

Version 0.2.0 can shorten the last retry delay and start a read after the
deadline. Since 0.3.0, a retry needs time for the full delay before the
[deadline](#timing-and-failures). If a check relied on that final read,
increase `timeoutMs` or lower `intervalMs`.

Long lists in `error.message` now show a sample. Check `error.code`,
`error.report` and `error.missingBefore` instead of matching the message.

### Upgrading from 0.1.0

If you call `readAll` through a `RemovalCheck` type, its result can now be an
array or an `IdSnapshot`. Use `'ids' in result` to narrow the object form.
Functions that declare their own array return type can keep it.

When handling a `StateprintError`, check `'created' in error.report` for an
import, `'remaining' in error.report` for a deletion, or `'changed' in error.report`
for an update. Imports and deletions can both report `MISSING_BEFORE` or
`UNEXPECTED_REMOVAL` and both can include `report.unexpectedlyRemoved`.
