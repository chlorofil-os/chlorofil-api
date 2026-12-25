/** L5: blob upload, read, conditional read, delete, limits and persistence in SQLite. */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { start, tempDir, uuid } from "./helpers.js";

test("blobs round-trip and survive a restart", async (t) => {
  const file = join(await tempDir(t), "db.sqlite");
  const first = await start(t, { API_MAX_BLOB_BYTES: "1024" }, file);
  const ws = uuid();
  await first.call("POST", "/workspaces", { body: { id: ws, title: "Files" } });
  const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
  const up = await first.call("POST", `/workspaces/${ws}/blobs`, {
    raw: bytes,
    headers: { "Content-Type": "image/png; charset=binary" },
  });
  assert.equal(up.status, 201, up.text);
  assert.deepEqual({ mime: up.json.mime, size: up.json.size }, { mime: "image/png", size: 6 });
  const tooBig = await first.call("POST", `/workspaces/${ws}/blobs`, {
    raw: Buffer.alloc(1025),
    headers: { "Content-Type": "application/octet-stream" },
  });
  assert.equal(tooBig.status, 413);
  await first.stop();

  const second = await start(t, { API_MAX_BLOB_BYTES: "1024" }, file);
  const path = `/workspaces/${ws}/blobs/${up.json.id}`;
  const res = await fetch(second.url + path);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  const etag = res.headers.get("etag");
  assert.equal((await second.call("GET", path, { headers: { "If-None-Match": etag } })).status, 304);
  assert.equal((await second.call("DELETE", path)).status, 204);
  assert.equal((await second.call("GET", path)).status, 404);
  assert.equal((await second.call("DELETE", path)).status, 404);
});
