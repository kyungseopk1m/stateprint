# Find edits in a Playwright run

The experimental reporter is available on `main`. It is not in the npm release
0.3.0. Run `npm ci && npm pack` in a Stateprint checkout and install the resulting
tarball as a dev dependency in the project that owns your Playwright tests.

Run a small suite against disposable data. The tests still perform their usual
writes. No changes to the specs, tracing or extra browser actions are needed.

```sh
npx playwright test tests/profile.spec.ts --reporter=list,stateprint/reporter
```

The flag replaces your configured reporters. To keep them, append
`['stateprint/reporter']` to the reporter array in your Playwright config.
Keep a regular reporter for failure details.

Look for lines starting with `stateprint `. Each contains one JSON object per
attempt. For example, a helper edited two fields and the test clicked Save.

```json
{
  "test": { "file": "profile.spec.ts", "line": 5 },
  "retry": 0,
  "status": "save",
  "segments": [
    {
      "boundary": "save",
      "fields": [
        { "action": "text", "at": { "file": "form.ts", "line": 7 } },
        { "action": "checkbox", "at": { "file": "form.ts", "line": 8 } }
      ],
      "at": { "file": "profile.spec.ts", "line": 11 }
    }
  ]
}
```

| Status | What to do |
| --- | --- |
| `save` | Start here. At least one group has multiple input locators and a likely save button. Check the boundary on each group. |
| `review` | Inspect the source for autosave, custom controls, multiple pages or a wizard. The reporter saw inputs but could not isolate a clear save. |
| `none` | No eligible group survived filtering. This can include single fields, creation flows and sensitive inputs. |
| `no-actions` | No supported input or click steps were observed in the test body. Check the runner version and wrappers. |
| `unsupported` | Locator metadata was missing. No partial results are emitted for that attempt. |
| `incomplete` | The test did not pass normally. Check failures, expected failures and skips separately. |

## Verify a candidate

Open the reported lines. Check that the inputs edit independent properties on
one existing record. If the source fits [the generator](generate.md), preview
the four checks there. Otherwise reuse your helpers to open the editor twice.
First open the second editor **after** the first save, then repeat with both
editors open **before** either save. Change a different field in each and read
both values from a fresh session or the API. Repeat in reverse order. A conflict
prompt can be the intended behavior. Neither label proves that a write took
place or that any value was lost. The reporter never generates or runs a replay.

## Limits and output

- Tested with Playwright 1.64.1 and 1.66.1. The reporter reads nested API steps
  via the reporter interface. Step titles and locator metadata can change.
  Input actions in hooks and fixtures are ignored.
- Field identity uses Playwright's locator description. Descriptions can be
  shortened, and two descriptions can point to the same element. The reporter
  cannot identify the record, frame or page reliably. It treats multiple observed
  page creations conservatively and can still combine unrelated inputs.
- English button and creation hints are heuristics. A custom save, a localized
  button, cancellation, keyboard shortcut or implicit navigation can be missed.
  Fields include text inputs, checkboxes and native selects.
- The reporter writes only to stdout. It omits input values, locator strings,
  URLs and test titles. It includes source paths relative to the test root
  (basenames outside it), line numbers when available, action types and retry
  numbers. Wrappers and transpilers can make several cases share a location.
  Review filenames before sharing. Other reporters, traces and test output can
  contain sensitive data.
