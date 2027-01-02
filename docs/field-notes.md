# Field notes from local editors

These local runs used the [recorder](record.md) during development of 0.5.0.
They describe specific fixtures and editor settings. They do not establish
a bug in every installation of an application.

## When save order matters

We edited two fields on a disposable record. In a serial run the second
editor opened **after** the first save. In a stale run both editors opened
**before** either save. We swapped the field order and repeated both
runs. Plain Playwright and direct database reads provided the comparison.

| Editor and fields | First field saved last from a stale tab | Second field saved last from a stale tab |
| --- | --- | --- |
| WordPress 7.2, title and body | Body reverted | Both kept |
| Piwigo 16.5.0, album name and description | Description reverted | Name reverted |
| Airflow 3.4.1, connection host and description | Both kept | Both kept |
| NetBox 4.7.8, manufacturer name and description | Second save rejected | Second save rejected |

All eight serial runs kept both edits. The recorder identified the three
overwrites and generated a failing Playwright test for each. None of
the other 13 cases produced an overwrite report. These are 16 distinct
scenarios across four fixtures, a small targeted check. Repeated runs
of generated tests are excluded.

## WordPress

Use a local published post with a plain body in the code editor. Enable
the Custom Fields panel and leave it empty. In our run, Save sent a JSON
POST for the post itself, then a multipart POST for metadata that redirected
to an HTML page. A stale title edit sent the old body along with the new
title. The reverse edit sent the body without the title.

Two things interrupted recording at [9852b1f](https://github.com/kyungseopk1m/stateprint/tree/9852b1f).
The draft didn't recognize `status: "publish"`. A hand-written verifier
worked for a quick edit, but waiting 11.5 seconds also captured a lock
refresh before Save.

Our [driver](record.md) opened the editor, demonstrated both edits and
read the saved values independently. We added this export for post 1
after inspecting the refresh request:

```js
export const backgroundForm = {
  path: '/wp-admin/admin-ajax.php',
  fields: {
    action: 'heartbeat',
    screen_id: 'post',
    has_focus: /true|false/,
    interval: '10',
    'data[wp-refresh-post-lock][post_id]': '1',
    'data[wp-refresh-post-lock][lock]': /[0-9]{10}:[0-9]+/,
    _nonce: /[A-Za-z0-9]{10}/,
  },
};
```

Check the payload in your own fixture. A heartbeat can carry other work.
Never exclude the entire AJAX endpoint. The rule lets the matching
request through and does not check whether the lock was renewed.

With Stateprint 0.6.0 or later, [inspect the idle editor](record.md#inspect-background-requests-before-editing)
first. After reviewing the payload, we replaced the rule above with
`wordpressPostLock('1')` from `stateprint/record`. Both rules counted
one refresh and two save requests during the same 11.5-second wait before
Save. Both generated one failing regression for the same stale edit.
The inspection takes an additional page visit. Skip it if you already
know the request and have checked its effects.

Set `$EDITOR_URL` to your loopback admin URL without a query. Navigate to
the post inside `open(page)`. Supply your own driver and disposable login:

```sh
npx stateprint record "$EDITOR_URL" --run --driver edit.mjs --storage-state login.json \
  --draft-writes checks.mjs --expect-status publish --save-recording edit.json --json
```

Check that the report counts the refresh separately from the two writes.
`publish` is a post state. Verify the post ID, the metadata request and
its effect in the [review callback](record.md#resume-after-one-demonstration).
Re-export `verifyWrites` from `edit.mjs`. Keep the post as saved and resume:

```sh
npx stateprint record "$EDITOR_URL" --run --driver edit.mjs --storage-state login.json \
  --resume edit.json --write lost.spec.ts
```

The recording contains the URL and both sets of field values. Keep it
and the login private. Reuse the same local login in Playwright when
running the generated test. Restore the fixture between independent runs.

## When the editor shows a cached value

On a disposable WordPress 7.2 site we edited Site Title and Tagline in
General Settings, resetting both options before each test. Serial edits
kept both changes. In both stale orders, the second save restored the
first field to its original value. We confirmed each result in MariaDB.

We then used Playwright to change only what a newly loaded editor showed
after the second submission. These display changes were test conditions,
not behavior we observed in an unmodified WordPress editor.

| Display after the second save | Editor checks | Generated checks with a read helper |
| --- | --- | --- |
| Both targets shown despite a lost edit | Missed both stale overwrites | Detected both |
| Old title shown after two successful saves | Failed both serial controls | Passed both |

The [storage checks](generate.md#verify-storage-with-a-read-helper) used
a helper that read the two options directly. We repeated the first display
condition using the WordPress REST index and Playwright's request fixture.
The `name` and `description` fields gave the same two passing controls
and two overwrite failures. An explicit check against the wrong site URL
stopped all four tests with `READ_ID_MISMATCH` before editing.

## Piwigo

In album properties, edit the name and description, leaving the parent
unchanged. Save Settings was a standalone `span` with ID
`cat-properties-save`. The earlier recorder saw the write but missed
the click. The same driver now records the click and checks the
`category_id` and query on the form-encoded XHR POST to
`ws.php?format=json&method=pwg.categories.setInfo`.

Use a [read helper](record.md#cross-check-a-saved-record) to read that
album's stored fields. One demonstration and a resume produced two
regressions. For this single request, you can also go straight to
`--write lost.spec.ts` without a draft.

Changing the parent adds a move request. After the move, saving again
can omit that request. Use the [one-shot check](#one-click-two-requests)
for this case. Reset the parent as well as the two text fields.

## Preserved edits and rejected saves

Airflow sent PATCH requests with a field mask. Its stale saves preserved
both fields. We also tried a deliberately incorrect rejection signal
that always returned true. Stateprint still reported preservation for
Airflow and reproduced the WordPress body overwrite with a single POST.

### NetBox

NetBox 4.7.8 returned HTTP 200 with a conflict warning when a stale
manufacturer form submitted the second edit. PostgreSQL kept the first
change in both orders. The default result is `inconclusive` with
`SECOND_SAVE_MISMATCH`. That alone can't explain why the edit didn't stick.

We added a [rejection check](record.md#identify-a-rejected-save-with-http-200)
to the driver alongside a read-only query for the manufacturer's name and
description. Here `url` is the exact edit URL of the disposable record.
The selector and English text are specific to this version and locale.

```js
export async function isRejected(response) {
  if (response.url() !== url || response.request().method() !== 'POST') return false;
  return response.frame().evaluate(html => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const alerts = doc.querySelectorAll(
      '#django-messages [role=alert]:has(.toast-header.text-bg-danger) .toast-body',
    );
    const warning = 'This object has been modified since the form was rendered. ' +
      "Please consult the object's change log for details.";
    return [...alerts].some(el => el.textContent.trim() === warning);
  }, await response.text());
}
```

Parsing the write response scopes the check to the alert in that submission.
The CLI reported `rejected` and stopped with exit 2. We used the replay API
on a fresh fixture for the reverse order and caught `SaveRejected`.
With the helper removed or returning false, the CLI stayed inconclusive.
Neither order generated an overwrite test.

## One click, two requests

We ran [`--check-save`](record.md#check-a-compound-save-once) against
three disposable installations. For each editor we compared a normal
save with an edit that only partly persisted. We repeated the actions
in plain Playwright, reopened the editor and checked the database.
We used the original application responses in these six cases. These
checks cover a single click, separately from the two-tab table above.

| Editor | Stored change | Change that did not persist | HTTP responses |
| --- | --- | --- | --- |
| Piwigo 16.5.0 | Album name and description | Move to a deleted parent | 200, 403 |
| Matomo 6.0.1 | Site-specific privacy settings | Site name and description | 200, 200 |
| WordPress 7.2 | Post title and body | Custom field key and value | 200, 302 |

All three normal controls reported `saved`. The other three reported
`partial-save`. These outcomes describe the stored fields. An application
may intentionally refuse one of the submitted changes.

### Piwigo album properties

We selected an empty destination album and deleted that destination from
another browser context before clicking Save Settings. The editor displayed
“Album updated” while the source album stayed at the root. The driver
checked the same album ID and read its name, comment and parent from
MariaDB. It mapped the two form submissions to `pwg.categories.setInfo`
and `pwg.categories.move` using the query and the submitted `category_id`.
It separately identified the parent picker's `pwg.categories.getAdminList`
lookup. All three calls used POST to the same path. Matching only the
path would confuse the lookup with the writes.

### Matomo site settings

We enabled site-specific privacy settings and submitted `0` as the
site name along with a new description. The first request saved the
privacy setting. The second returned a JSON error about the name with
HTTP 200. A valid name saved both groups. We read the site fields and
site-specific options together for the same site.

### WordPress custom fields

In the code editor we modified a published post and renamed a custom
field from `edition` to `_edition` while changing its value. The post
saved, but the protected key change and value did not persist. We
checked the same post and metadata row after the multipart submission.
Renaming the key to `editionnext` saved both groups.

On WordPress 7.2 we also interrupted the post request in two ways using
Playwright on a disposable site. In both runs the editor skipped the
metadata request. We compared the same four columns in MariaDB twice.

| Interruption | Title and body | Custom key and value |
| --- | --- | --- |
| Before reaching WordPress | Both initial | Both initial |
| After WordPress returned 200, before the editor received it | Both at target | Both initial |

Both runs returned `MISSING_WRITE` (exit 2). The development version
[shows these observations](record.md#read-the-effect-report) without
claiming why a request was missing. With both requests intact, WordPress
trimmed trailing spaces from the title but preserved them in a custom
field value. Only the title case returned `UNEXPECTED_CHANGE`.
