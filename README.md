# chlorofil-api

A single-user document storage starter for [ChloroFilOS](https://github.com/chlorofil-os/chlorofil)
and [chlorofil-app](https://github.com/chlorofil-os/chlorofil-app). Node.js 24 serves the
[L0 HTTP contract](https://github.com/chlorofil-os/chlorofil/blob/0e04d63c2338906a9363a84d58fcf60ab3573862/contract/openapi.yaml)
using built-in HTTP and SQLite modules. There are no package dependencies.

## Start on a development host

```sh
npm run check
npm start
```

The server listens on `http://127.0.0.1:4014` and creates `data/workspaces.sqlite` on first
start. Override `HOST`, `PORT` or `DB_PATH` in the environment. Use `DB_PATH=:memory:` for
a disposable session. The tests use temporary databases and ephemeral ports.

**Keep the API and its proxy on loopback.** Anyone who can reach the service can read and
replace a workspace given its ID and current revision. Add authentication and workspace
authorization before exposing it to other users.

## Connect the starter app

The [example patch](examples/chlorofil-app.patch) targets
[chlorofil-app at c4218bf](https://github.com/chlorofil-os/chlorofil-app/tree/c4218bf7563d5a331e5cf85fccd1638846dcba0d).
With both projects side by side on the same development host, start this API, then run
these commands in a disposable checkout of the app.

```sh
git apply --check ../chlorofil-api/examples/chlorofil-app.patch
git apply ../chlorofil-api/examples/chlorofil-app.patch
npm ci
npm run dev
```

Open the Vite URL, increment **Cups of coffee**, then open the same URL in a fresh browser
profile. The count should persist. The sample UUID selects one shared workspace. Change it
to start another. Existing browser-only data stays in the original browser.

The patch replaces the app's `storage` option with `backend` because explicit storage takes
precedence. It keeps the seed and assistant settings. Vite strips `/api` before forwarding
requests to port 4014. A built app needs the equivalent same-origin proxy on its host.

## HTTP behavior

| Request | Result |
| --- | --- |
| GET /capabilities | L0, anonymous access, client conflict resolution, 30-second minimum poll interval |
| GET /workspaces/{uuid}/document | JSON and strong ETag, 404 if absent, 304 for a matching If-None-Match |
| PUT with If-None-Match: * | Create the document and return 201 |
| PUT with If-Match: "revision" | Replace the document atomically and return 200 |

Both writes use the document path and JSON content type. Success returns `{"rev":"…"}`
and a new ETag. Keep the quotes when sending the ETag back. Missing preconditions return
428. A stale write returns 412 with `currentRev`. Reload and reconcile before retrying.

The server checks the root, required card fields, unique IDs, tree depth (128 below root)
and size (4 MiB). It preserves card data, extension fields and UI state, fills missing card
timestamps and drops write-only `meta`. It does not validate every optional card field.
Unsupported levels return 501. Per-card sync, streams, sharing and file uploads are outside
this starter's scope.

Gitea Actions runs `npm run check` on pushes and pull requests.
