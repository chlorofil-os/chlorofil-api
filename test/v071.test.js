/**
 * The framework contract's 0.7.1 rules, ported from its contract-fake tests: private paths on card
 * writes and creates, the document replace reset, the empty pull, card patch capabilities, and a
 * deleted workspace's scheduled notifications.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { sse, start, tokenOf, usersFile, uuid } from "./helpers.js";

const merge = "application/merge-patch+json";

/** A server with users ana (owner of a new workspace) and ben; resolves `{ call, url, ws }`. */
async function workspace(t) {
  const file = await usersFile(t, ["ana", "ben"]);
  const server = await start(t, { API_USERS_FILE: file });
  const ws = uuid();
  const created = await server.call("POST", "/workspaces", { body: { id: ws, title: "W" }, user: "ana" });
  assert.equal(created.status, 201);
  return { ...server, ws };
}

const card = (id, data = {}) => ({
  id,
  parentId: "root",
  orderKey: "V",
  type: "vault",
  title: "Vault",
  autoTitle: false,
  data,
});

/** Ben as editor on the root, and `/secret` of type `vault` owner-only. */
async function vaults(call, ws) {
  const granted = await call("POST", `/workspaces/${ws}/cards/root/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "editor" },
  });
  assert.equal(granted.status, 201);
  const schemas = await call("GET", `/workspaces/${ws}/schemas`, { user: "ana" });
  const put = await call("PUT", `/workspaces/${ws}/schemas`, {
    user: "ana",
    headers: { "If-Match": schemas.headers.get("etag") },
    body: { types: { vault: { privatePaths: [{ path: "/secret", level: "owner" }] } } },
  });
  assert.equal(put.status, 200);
}

const ownerReads = async (call, ws, id) =>
  (await call("GET", `/workspaces/${ws}/cards/${id}`, { user: "ana" })).json?.records?.[0]?.data;

test("private paths: create, patch and move answer an editor without them", async (t) => {
  const { call, ws } = await workspace(t);
  await vaults(call, ws);
  const id = uuid();
  const cards = `/workspaces/${ws}/cards`;
  const created = await call("POST", cards, { user: "ana", body: card(id, { secret: "s3", n: 1 }) });
  assert.deepEqual(created.json.data, { secret: "s3", n: 1 });

  const replayed = await call("POST", cards, { user: "ben", body: card(id, { secret: "s3", n: 1 }) });
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.json.data, { n: 1 });

  const patched = await call("PATCH", `${cards}/${id}`, {
    user: "ben",
    type: merge,
    headers: { "If-Match": created.headers.get("etag") },
    body: { data: { n: 2 } },
  });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json.data, { n: 2 });

  const moved = await call("POST", `${cards}/${id}/move`, {
    user: "ben",
    headers: { "If-Match": patched.headers.get("etag") },
    body: { newParentId: "root", orderKey: "W" },
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.json.data, { n: 2 });
  assert.deepEqual(await ownerReads(call, ws, id), { secret: "s3", n: 2 });
});

test("private paths: an editor's value there is ignored on a create and its replay", async (t) => {
  const { call, ws } = await workspace(t);
  await vaults(call, ws);
  const id = uuid();
  const sent = card(id, { secret: "mine", n: 1 });
  const cards = `/workspaces/${ws}/cards`;
  assert.equal((await call("POST", cards, { user: "ben", body: sent })).status, 201);
  assert.deepEqual(await ownerReads(call, ws, id), { n: 1 });
  const replayed = await call("POST", cards, { user: "ben", body: sent });
  assert.deepEqual([replayed.status, replayed.json.data], [200, { n: 1 }]);
});

test("private paths: an editor's value there is ignored on a push, and the same create pushed again applies", async (t) => {
  const { call, ws } = await workspace(t);
  await vaults(call, ws);
  const id = uuid();
  const push = () =>
    call("POST", `/workspaces/${ws}/sync/push`, {
      user: "ben",
      body: { mutations: [{ mutationId: uuid(), baseRev: null, record: card(id, { secret: "mine", n: 1 }) }] },
    });
  assert.equal((await push()).json.applied.length, 1);
  assert.deepEqual(await ownerReads(call, ws, id), { n: 1 });
  assert.equal((await push()).json.applied.length, 1);
});

test("private paths: an owner's value is kept, also in an import that runs as a job", async (t) => {
  const { call, ws } = await workspace(t);
  await vaults(call, ws);
  const id = uuid();
  const other = uuid();
  await call("POST", `/workspaces/${ws}/cards`, { user: "ana", body: card(id, { secret: "s3" }) });
  assert.deepEqual(await ownerReads(call, ws, id), { secret: "s3" });
  const read = await call("GET", `/workspaces/${ws}/document`, { user: "ana" });
  const tree = read.json.tree;
  const file = {
    format: "chlorofil.workspace",
    exportedAt: new Date().toISOString(),
    tree: { ...tree, children: [...tree.children, { ...card(other, { secret: "new" }), children: [] }] },
  };
  const job = await call("POST", `/workspaces/${ws}/import`, {
    user: "ana",
    headers: { "If-Match": read.headers.get("etag") },
    body: file,
  });
  assert.equal(job.status, 202);
  const until = Date.now() + 5000;
  let data;
  while (Date.now() < until) {
    data = await ownerReads(call, ws, other);
    if (data) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(data, { secret: "new" });
});

test("PUT …/document sends workspace.reset with the new rev, reason document-replaced", async (t) => {
  const { call, url, ws } = await workspace(t);
  const path = `/workspaces/${ws}/document`;
  const read = await call("GET", path, { user: "ana" });
  const stream = sse(`${url}/workspaces/${ws}/sync/stream`, 10, 1500, {
    Authorization: `Bearer ${tokenOf("ana")}`,
  });
  await new Promise((r) => setTimeout(r, 200));
  const put = await call("PUT", path, { user: "ana", headers: { "If-Match": read.headers.get("etag") }, body: read.json });
  assert.equal(put.status, 200);
  const { events } = await stream;
  const resets = events.filter((e) => e.event === "workspace.reset");
  assert.deepEqual(
    resets.map((e) => e.data.data),
    [{ reason: "document-replaced", rev: put.json.rev }],
  );
});

test("an empty pull answers the request's checkpoint when only unreadable cards changed", async (t) => {
  const { call, ws } = await workspace(t);
  const cards = `/workspaces/${ws}/cards`;
  const shared = uuid();
  const other = uuid();
  await call("POST", cards, { user: "ana", body: card(shared) });
  await call("POST", `${cards}/${shared}/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "viewer" },
  });
  const pull = `/workspaces/${ws}/sync/pull`;
  const first = await call("GET", pull, { user: "ben" });
  const checkpoint = String(first.json.checkpoint);
  await call("POST", cards, { user: "ana", body: card(other) });

  const empty = await call("GET", `${pull}?checkpoint=${checkpoint}`, { user: "ben" });
  assert.deepEqual(empty.json, { changes: [], checkpoint, hasMore: false });

  const own = await call("GET", `${pull}?checkpoint=${checkpoint}`, { user: "ana" });
  assert.deepEqual(own.json.changes.map((c) => c.id), [other]);
  assert.notEqual(own.json.checkpoint, checkpoint);
});

test("a card patch takes the known capability booleans only", async (t) => {
  const { call, ws } = await workspace(t);
  const id = uuid();
  const created = await call("POST", `/workspaces/${ws}/cards`, { user: "ana", body: card(id) });
  const patch = (capabilities) =>
    call("PATCH", `/workspaces/${ws}/cards/${id}`, {
      user: "ana",
      type: merge,
      headers: { "If-Match": created.headers.get("etag") },
      body: { capabilities },
    });
  for (const bad of [{ canFly: true }, { canMove: "no" }, { canMove: null }, []]) {
    const refused = await patch(bad);
    assert.deepEqual([bad, refused.status], [bad, 400]);
    assert.equal(refused.json.errors[0].pointer, "/capabilities");
  }
  const patched = await patch({ canMove: false });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json.capabilities, { canMove: false });
});

test("deleting a workspace drops its scheduled notifications", async (t) => {
  const { call, ws } = await workspace(t);
  const deliverAt = new Date(Date.now() + 1000).toISOString();
  const reminder = { kind: "task.due", level: "info", text: "Due", deliverAt };
  const scheduled = await call("POST", `/workspaces/${ws}/notifications`, {
    user: "ana",
    body: { ...reminder, recipients: { principals: ["ana"] }, key: "due" },
  });
  assert.equal(scheduled.json.status, "scheduled");
  assert.equal((await call("DELETE", `/workspaces/${ws}`, { user: "ana" })).status, 204);
  assert.equal((await call("DELETE", `/workspaces/${ws}/notifications/scheduled/due`, { user: "ana" })).status, 410);

  const kept = uuid();
  await call("POST", "/workspaces", { user: "ana", body: { id: kept, title: "Kept" } });
  await call("POST", `/workspaces/${kept}/notifications`, {
    user: "ana",
    body: { ...reminder, text: "Still due", recipients: { principals: ["ana"] } },
  });
  const inbox = async () => (await call("GET", "/me/notifications", { user: "ana" })).json.items.map((n) => n.text);
  const until = Date.now() + 5000;
  let texts = [];
  while (Date.now() < until) {
    texts = await inbox();
    if (texts.includes("Still due")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(texts, ["Still due"]);
});
