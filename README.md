# chlorofil-api

A document and sync backend for [ChloroFilOS](https://github.com/chlorofil-os/chlorofil)
and [chlorofil-app](https://github.com/chlorofil-os/chlorofil-app). Node.js 24 serves the
whole [backend contract](contract/openapi.yaml) (levels L0–L5, the SSE events in
[contract/asyncapi.yaml](contract/asyncapi.yaml)) using built-in HTTP, crypto and SQLite modules.
There are no package dependencies. Per-operation status: [docs/contract-coverage.md](docs/contract-coverage.md).

## Start on a development host

```sh
npm run check
npm start
```

The server listens on `http://127.0.0.1:4014` and creates `data/workspaces.sqlite` on first
start. Override `HOST`, `PORT` or `DB_PATH` in the environment. Use `DB_PATH=:memory:` for
a disposable session. The tests start their own servers on temporary databases and ephemeral
ports.

**Keep the API and its proxy on loopback** unless bearer auth is on (below). Without a users file
anyone who can reach the service can read and replace every workspace.

## Design

`src/engine.js` holds every workspace in memory and implements the contract's rules: placement
and capability checks, tombstones, checkpoints, ETags, merge patch, L4 roles and private paths,
history, activity, notifications. It is derived from the framework's contract fake
(`contract/fake/server.mjs`) by way of the chlorofil-collab engine. Every request that changes
state marks what changed; `src/store.js` writes that to SQLite in one transaction before the
answer is sent, and loads everything back at boot. Revisions and checkpoints survive restarts,
so clients keep their ETags and resume pulls and streams. A failed write ends the process, so a
supervisor restarts it from the database. One process owns the database file.

| File | What |
| --- | --- |
| `src/main.js` | Entry point: environment, listen, signals |
| `src/server.js` | HTTP server: store, auth, transport, routes |
| `src/engine.js` | Contract operations and state |
| `src/store.js` | SQLite write-through persistence (cards, versions, activity, blobs, inboxes, push replays) |
| `src/auth.js` | Bearer tokens from a users file |
| `src/delivery.js` | Notification transport: signed webhooks, Web Push (RFC 8291 / 8292) |
| `contract/` | Vendored copy of the framework's contract files (see below) |
| `scripts/contract-fuzz.mjs` | Schemathesis against this server |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST`, `PORT`, `DB_PATH` | `127.0.0.1`, `4014`, `data/workspaces.sqlite` | Listen address and database |
| `API_USERS_FILE` | unset | Bearer auth from this file (format in `src/auth.js`); turns on L4, `activity`, `notifications`, `GET /me` |
| `API_LEVELS` | `L0,L1,L2,L3,L5` (anonymous), `L0`–`L5` (bearer) | Levels served; L4 needs bearer auth |
| `API_FEATURES` | `import,importAsync,export,history` (+ `activity,notifications` with bearer, + `assistant` with an upstream or script) | Optional features |
| `API_ALLOWED_ORIGINS` | none | Comma-separated browser origins granted credentialed CORS; requests without `Origin` get `*` |
| `API_CONFLICT_POLICY` | `client` | `client` or `server-lww` |
| `API_MAX_DOCUMENT_BYTES`, `API_MAX_CARD_DATA_BYTES`, `API_MAX_BLOB_BYTES` | 4 MiB, 1 MiB, 10 MiB | Limits advertised in `GET /capabilities` |
| `API_TOMBSTONE_RETENTION` | `2592000` | Seconds; older checkpoints answer 410 / `workspace.reset` |
| `API_POLL_MIN_SECONDS` | `30` | `limits.pollMinSeconds` |
| `API_ASSISTANT_UPSTREAM` | unset | A `createAssistantTurn` server on loopback (the framework's `contract/dev/assistant.mjs`) that checked turns are relayed to |
| `API_ASSISTANT_SCRIPT` | unset | JSON file of scripted turns, for tests |
| `API_VAPID_PUBLIC_KEY`, `API_VAPID_PRIVATE_KEY`, `API_VAPID_SUBJECT` | unset | Web Push (base64url raw P-256 point and scalar); advertises the `webPush` connector |
| `API_WEBHOOK_ALLOW_PRIVATE` | `false` | Let webhook channels reach private addresses |
| `API_LOG_REQUESTS` | `true` | One log line per request |

## Connect the starter app

The [example patch](examples/chlorofil-app.patch) targets
[chlorofil-app at c2111d1](https://github.com/chlorofil-os/chlorofil-app/tree/c2111d1bc993f606b459b47efe8d824f28213aa7)
(the 0.7.1 starter; CI applies it to the app's `main`).
With both projects side by side on the same development host, start this API, then run
these commands in a disposable checkout of the app.

```sh
git apply --check ../chlorofil-api/examples/chlorofil-app.patch
git apply ../chlorofil-api/examples/chlorofil-app.patch
npm ci
npm run dev
```

Open the Vite URL (`npm run dev -- --host 0.0.0.0` to reach it from another machine), increment
**Cups of coffee**, then open the same URL in a fresh browser profile. The count should persist.
The app works with every workspace this API lists (0.7, decision 250): the first start creates
one with the seed, and **New workspace…** in the workspace menu adds more on the server. The
sample UUID is only the workspace an offline start falls back to (decision 321). Existing
browser-only data stays in the original browser.

The patch replaces the app's `directory` option with `backend` because an explicit directory
takes precedence. It keeps the seed and assistant settings. Vite strips `/api` before forwarding
requests to port 4014. A built app needs the equivalent same-origin proxy on its host. The client
uses every level the server advertises (per-card sync and the stream at L2/L3).

## Contract and checks

`contract/openapi.yaml`, `contract/asyncapi.yaml` and `contract/schemathesis.toml` are copies of
the framework's `contract/` at tag `v0.7.1` (release 0.7.1). Replace them when the
framework's contract changes and update `docs/contract-coverage.md`.

- `npm run check`: syntax check and `node --test` (unit tests plus HTTP tests against real server
  processes).
- `npm run contract:fuzz`: Schemathesis (`uvx schemathesis==4.31.0`, or `FUZZ_RUNNER=docker`)
  against a server with bearer auth and every level, as the framework's `contract:fuzz` does
  against its fake. Needs uv or Docker.

- `npm run app:check`: chlorofil-app (`APP_SRC`, default `../chlorofil-app`) with
  `examples/chlorofil-app.patch` applied, `npm ci`, `npm run build`, then `vite preview` of the
  build against this API and `scripts/app-e2e.mjs` in Chromium: the seed loads from the API, the
  counter's count reaches the server and a fresh browser context shows it, no console errors or
  unexpected failed requests. Needs network for `npm ci` and Playwright's Chromium.

GitHub Actions (`.github/workflows/ci.yml`) runs all three on pushes and pull requests:
`app:check` against `main` of the public chlorofil-app, `contract:fuzz` with uv. Gitea Actions
(`.gitea/workflows/ci.yml`) runs `npm run check`.
