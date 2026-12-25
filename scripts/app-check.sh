#!/usr/bin/env bash
# chlorofil-app against this API: copies the app (APP_SRC, default ../chlorofil-app) to a scratch
# directory, applies examples/chlorofil-app.patch, `npm ci`, `npm run build`, then starts this
# API on 127.0.0.1:4014 (the patch's proxy target, in-memory database) and `vite preview` of the
# build (its `/api` proxy comes from the patched `server.proxy`), and runs scripts/app-e2e.mjs in
# Chromium. Needs network for `npm ci` and Playwright's Chromium for the app's @playwright/test.
# Exit code: the first failing step's.
set -euo pipefail
API_DIR=$(cd "$(dirname "$0")/.." && pwd)
APP_SRC=${APP_SRC:-$API_DIR/../chlorofil-app}
WORK=${APP_WORK:-$(mktemp -d /tmp/chlorofil-app-check.XXXXXX)}
PREVIEW_PORT=${PREVIEW_PORT:-4173}
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

rsync -a --delete --exclude=node_modules --exclude=dist --exclude=.git --exclude=tmp "$APP_SRC/" "$WORK/"
cd "$WORK"
git apply --check "$API_DIR/examples/chlorofil-app.patch"
git apply "$API_DIR/examples/chlorofil-app.patch"
npm ci --no-audit --no-fund
npm run build

DB_PATH=:memory: PORT=4014 HOST=127.0.0.1 API_LOG_REQUESTS=false node "$API_DIR/src/main.js" &
pids+=($!)
npx vite preview --host 127.0.0.1 --port "$PREVIEW_PORT" --strictPort >/tmp/chlorofil-app-preview.log 2>&1 &
pids+=($!)
curl -sf --retry 50 --retry-delay 1 --retry-all-errors -o /dev/null "http://127.0.0.1:4014/capabilities"
curl -sf --retry 50 --retry-delay 1 --retry-all-errors -o /dev/null "http://127.0.0.1:$PREVIEW_PORT/"
cp "$API_DIR/scripts/app-e2e.mjs" e2e/app-e2e.mjs
BASE_URL="http://127.0.0.1:$PREVIEW_PORT" API_URL="http://127.0.0.1:4014" node e2e/app-e2e.mjs
