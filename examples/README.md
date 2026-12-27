# Stateprint examples

Both examples use the local checkout of [Stateprint](../README.md) and Node.js 22 or later.

## Offline playground

```sh
git clone https://github.com/kyungseopk1m/stateprint.git
cd stateprint
npm ci
npm run demo
```

Open the printed file URL. The [playground](./playground) runs the
package against an in-memory profile. No browser download, server, or Docker
setup is needed.

1. Turn off **Check other fields**. The test passes despite the overwrite.
2. Turn it back on. Stateprint identifies `city` as the field that changed.
3. Choose **Name only** to see the fix, or **Lost write** to simulate a save
   that never took effect.

## Reproduce a partial delete in CouchDB

The [example](./couchdb.mjs) starts a disposable CouchDB 3.5.4 container
and opens Fauxton 1.3.9 in Chromium. It deletes two documents, then repeats
the test in a fresh database with one edit between selection and deletion.
Start Docker and run these commands from the cloned repository.

```sh
npm ci
npx playwright install chromium --only-shell
npm run demo:couchdb
```

Both requests return HTTP 201. In the second run Fauxton displays both a
success message and a failure notice.

```text
fresh · HTTP 201 · Successfully deleted your docs
Stateprint · PASS · Still present: []
stale · HTTP 201 · Successfully deleted your docs / Failed to delete: alpha
Stateprint · PARTIAL_REMOVAL · Still present: ["alpha"]
```

The example checks the result against a full database read and removes the
container on exit. It never connects to an existing CouchDB instance.
On main it also runs two imports against a CouchDB validation rule. Both
return HTTP 201. One omits a required title and produces `PARTIAL_CREATION`.
