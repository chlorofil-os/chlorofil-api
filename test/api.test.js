import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApi } from "../src/server.js";

const path = "/workspaces/" + randomUUID() + "/document";
const create = { "If-None-Match": "*" };
const card = { id: "root", title: "Home", type: "card", autoTitle: false, data: {}, children: [] };
const doc = {
  tree: { ...card, children: [{ ...card, id: randomUUID(), type: "counter", data: { count: 2 } }] },
  ui: { theme: "dark" },
  meta: { tool: "workspace.card.create", caller: "ui" },
};

async function start(t, file = ":memory:") {
  const server = createApi(file).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  function close() {
    if (!server.listening) return;
    server.close();
    return once(server, "close");
  }
  t.after(close);
  return {
    close,
    get: (route = path, headers = {}) => fetch(url + route, { headers }),
    put: (headers, body = doc) =>
      fetch(url + path, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
  };
}

test("discovery, missing document and unsupported levels", async (t) => {
  const { get } = await start(t);
  const caps = await (await get("/capabilities")).json();
  assert.deepEqual(caps.levels, ["L0"]);
  assert.deepEqual(caps.auth, [{ type: "none" }]);
  assert.equal((await get()).status, 404);
  assert.equal((await get("/workspaces")).status, 501);
  assert.equal((await get("/workspaces/invalid/document")).status, 400);
});

test("reopen SQLite, preserve nested data, omit write metadata and support polling", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chlorofil-"));
  const file = join(dir, "test.sqlite");
  try {
    const first = await start(t, file);
    const saved = await first.put(create);
    assert.equal(saved.status, 201);
    const tag = saved.headers.get("etag");
    assert.equal(tag, JSON.stringify((await saved.json()).rev));
    await first.close();
    const second = await start(t, file);
    const response = await second.get();
    assert.equal(response.headers.get("etag"), tag);
    const body = await response.json();
    assert.deepEqual(body.ui, doc.ui);
    assert.equal(body.meta, undefined);
    assert.deepEqual(body.tree.children[0].data, { count: 2 });
    assert.ok(Date.parse(body.tree.createdAt));
    const poll = await second.get(path, { "If-None-Match": tag });
    assert.equal(poll.status, 304);
    assert.equal(poll.headers.get("etag"), tag);
    assert.equal(await poll.text(), "");
    assert.equal((await second.get("/workspaces/" + randomUUID() + "/document")).status, 404);
    await second.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only one writer can advance a revision", async (t) => {
  const { put, get } = await start(t);
  assert.equal((await put({})).status, 428);
  const missing = await put({ "If-Match": '"missing"' });
  assert.equal(missing.status, 412);
  assert.equal((await missing.json()).currentRev, null);
  const created = await put(create);
  assert.equal((await put(create)).status, 412);
  const headers = { "If-Match": created.headers.get("etag") };
  const writes = await Promise.all(
    ["A", "B"].map((title) => put(headers, { tree: { ...card, title } })),
  );
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 412]);
  const winner = writes.findIndex((r) => r.ok);
  const rev = (await writes[winner].json()).rev;
  assert.equal((await writes[1 - winner].json()).currentRev, rev);
  const response = await get();
  assert.equal(response.headers.get("etag"), JSON.stringify(rev));
  assert.equal((await response.json()).tree.title, ["A", "B"][winner]);
});

test("invalid writes return Problem Details and leave storage empty", async (t) => {
  const { put, get } = await start(t);
  for (const [body, status] of [
    ["{", 400],
    [{ tree: {} }, 400],
    [{ tree: { ...card, children: [card] } }, 409],
    [{ tree: { ...card, title: "x".repeat(201) } }, 400],
    ["x".repeat(4194305), 413],
  ]) {
    const response = await put(create, body);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    assert.equal((await response.json()).status, status);
  }
  assert.equal((await get()).status, 404);
});

test("ambiguous and weak preconditions cannot overwrite an existing workspace", async (t) => {
  const { put, get } = await start(t);
  const saved = await put(create);
  const tag = saved.headers.get("etag");
  assert.equal((await put({ ...create, "If-Match": tag })).status, 400);
  assert.equal((await put({ "If-Match": "W/" + tag })).status, 412);
  assert.equal((await get(path, { "If-None-Match": "W/" + tag })).status, 304);
  assert.equal((await get()).headers.get("etag"), tag);
});

test("tree depth is bounded and extension fields survive", async (t) => {
  const { get, put } = await start(t);
  const { maxDepth } = (await (await get("/capabilities")).json()).limits;
  let children = [];
  for (let i = 0; i <= maxDepth; i++) {
    children = [{ ...card, id: randomUUID(), children }];
  }
  assert.equal((await put(create, { tree: { ...card, children } })).status, 400);
  const tree = { ...card, children: children[0].children, custom: { example: true } };
  assert.equal((await put(create, { tree })).status, 201);
  assert.deepEqual((await (await get()).json()).tree.custom, tree.custom);
});
