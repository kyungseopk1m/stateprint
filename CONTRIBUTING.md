# Contributing to Stateprint

Start with a result that surprised you. A test that passes after a lost write
is as useful as one that fails after a correct write.

## Reproduce it

Use synthetic IDs and a disposable test account. Include the expectation,
the initial state, what the action did, and each subsequent read in order.
Say whether you used `lookup`, `readAll`, or `read`. For timing issues, include
the retry settings and the event the action waited for.

A small array of snapshots often reproduces the problem without a server.
See [collection tests](test/collection.test.mjs) for examples. For reports
that may expose data, follow [the security policy](SECURITY.md).

## Run the checks

Use Node.js 22 or later and npm. From a clean checkout, run

```sh
npm ci
npm test
npx playwright install chromium --only-shell
npm run test:browser
npm run demo:playwright
```

- `npm test` builds the library, checks types, runs the unit tests and
  installs the packed archive in a fresh project. It runs examples from the
  README and the [guide](docs/guide.md) against that installation and
  runs publint in strict mode.
- `npm run test:browser` uses Chromium with local HTTP servers and an
  offline HTML file. The test data is disposable.
- `npm run demo:playwright` runs the [two-tab editor](examples/playwright/save.spec.mjs), [concurrent edits](examples/playwright/concurrent.spec.mjs) and, when SQLite is enabled, the [delete example](examples/playwright/delete.spec.mjs) with Playwright Test.
- `npm run demo:couchdb` is optional. It starts its own local Docker
  container. Use it to compare the results with real CouchDB batch writes.

## Change a check

Include one example that should pass and one that should fail. Count writes
when testing retries. A failed precondition should stop the action, and a
retry should only repeat the read. Keep stored field values out of reports.

For a public type change, update [the consumer tests](test/types.ts) with
valid and invalid calls. After a build, check the oldest supported compiler
with `npm exec --yes --package=typescript@5.4.5 -- tsc -p test/tsconfig.json`.

Keep examples in English and note unreleased behavior in the README.
Explain any change to error codes or report shapes so users can update their
assertions. Please follow the [code of conduct](CODE_OF_CONDUCT.md).
