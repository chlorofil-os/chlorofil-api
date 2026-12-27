/** L1: workspaces, card CRUD, move, placement rules, schemas, history, export and import. */
import assert from "node:assert/strict";
import test from "node:test";
import { node, start, uuid } from "./helpers.js";

const merge = "application/merge-patch+json";

async function workspace(call, title = "Work") {
  const id = uuid();
  const res = await call("POST", "/workspaces", { body: { id, title } });
  assert.equal(res.status, 201, res.text);
  return id;
}

const cardBody = (parentId, extra = {}) => ({
  id: uuid(),
  parentId,
  orderKey: "V",
  type: "note",
  title: "Note",
  autoTitle: false,
  data: { text: "" },
  ...extra,
});

test("workspaces: create is idempotent, list, get and delete", async (t) => {
  const { call } = await start(t);
  const id = uuid();
  const created = await call("POST", "/workspaces", { body: { id, title: "One" } });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("location"), `/workspaces/${id}`);
  assert.equal((await call("POST", "/workspaces", { body: { id, title: "One" } })).status, 200);
  assert.equal((await call("POST", "/workspaces", { body: { id, title: "Other" } })).status, 409);
  assert.equal((await call("POST", "/workspaces", { body: { id: "x", title: "Bad" } })).status, 400);
  const list = (await call("GET", "/workspaces")).json;
  assert.deepEqual(list.items.map((w) => w.title), ["One"]);
  const got = await call("GET", `/workspaces/${id}`);
  assert.equal(got.json.title, "One");
  assert.equal((await call("DELETE", `/workspaces/${id}`, { headers: { "If-Match": '"stale"' } })).status, 412);
  assert.equal((await call("DELETE", `/workspaces/${id}`)).status, 204);
  const gone = await call("GET", `/workspaces/${id}`);
  assert.deepEqual([gone.status, gone.json.type], [410, "urn:chlorofil:problem:workspace-gone"]);
  assert.equal((await call("PUT", `/workspaces/${id}`, { body: {} })).status, 405);
});

test("cards: create, idempotent replay, read with depth, merge patch, delete subtree", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const base = `/workspaces/${ws}/cards`;
  const parent = cardBody("root", { type: "folder" });
  const created = await call("POST", base, { body: parent });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("etag"), JSON.stringify(created.json.rev));
  assert.equal((await call("POST", base, { body: parent })).status, 200);
  assert.equal((await call("POST", base, { body: { ...parent, title: "Else" } })).json.type, "urn:chlorofil:problem:id-conflict");
  const child = cardBody(parent.id);
  const grand = cardBody(child.id);
  await call("POST", base, { body: child });
  await call("POST", base, { body: grand });
  assert.equal((await call("POST", base, { body: cardBody(uuid()) })).json.type, "urn:chlorofil:problem:parent-not-found");

  const shallow = (await call("GET", `${base}/${parent.id}?depth=1`)).json;
  assert.deepEqual(shallow.records.map((r) => r.id), [parent.id, child.id]);
  assert.equal(shallow.truncated, true);
  assert.equal((await call("GET", `${base}/${parent.id}?depth=-1`)).status, 400);

  const rev = JSON.stringify(created.json.rev);
  const path = `${base}/${parent.id}`;
  assert.equal((await call("PATCH", path, { body: { title: "Renamed" }, type: merge })).status, 428);
  assert.equal((await call("PATCH", path, { body: { title: "Renamed" }, headers: { "If-Match": rev } })).status, 415);
  assert.equal((await call("PATCH", path, { body: { type: "x" }, type: merge, headers: { "If-Match": rev } })).status, 400);
  const patched = await call("PATCH", path, { body: { title: "Renamed", data: { text: "hi", extra: 1 } }, type: merge, headers: { "If-Match": rev } });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.title, "Renamed");
  assert.deepEqual(patched.json.data, { text: "hi", extra: 1 });
  const removed = await call("PATCH", path, { body: { data: { extra: null } }, type: merge, headers: { "If-Match": patched.headers.get("etag") } });
  assert.deepEqual(removed.json.data, { text: "hi" });
  assert.equal((await call("PATCH", path, { body: { title: "Stale" }, type: merge, headers: { "If-Match": rev } })).status, 412);

  const del = await call("DELETE", path, { headers: { "If-Match": removed.headers.get("etag") } });
  assert.equal(del.status, 200);
  assert.deepEqual(del.json.deleted, [parent.id, child.id, grand.id]);
  assert.equal((await call("GET", `${base}/${grand.id}`)).status, 404);
  const again = await call("DELETE", path, { headers: { "If-Match": '"anything"' } });
  assert.deepEqual(again.json.deleted, []);
  assert.equal((await call("DELETE", `${base}/root`, { headers: { "If-Match": "*" } })).json.type, "urn:chlorofil:problem:root-immutable");
});

test("move: reorder, re-parent, cycle and capability rules", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const base = `/workspaces/${ws}/cards`;
  const a = (await call("POST", base, { body: cardBody("root", { orderKey: "V" }) })).json;
  const b = (await call("POST", base, { body: cardBody("root", { orderKey: "W" }) })).json;
  const c = (await call("POST", base, { body: cardBody(a.id) })).json;
  const move = (id, rev, newParentId, orderKey) =>
    call("POST", `${base}/${id}/move`, { body: { newParentId, orderKey }, headers: { "If-Match": JSON.stringify(rev) } });
  const reordered = await move(a.id, a.rev, "root", "X");
  assert.equal(reordered.status, 200, reordered.text);
  assert.equal(reordered.json.orderKey, "X");
  const kids = (await call("GET", `${base}/root?depth=1`)).json.records.slice(1).map((r) => r.id);
  assert.deepEqual(kids, [b.id, a.id]);
  assert.equal((await move(a.id, reordered.json.rev, c.id, "V")).json.type, "urn:chlorofil:problem:move-cycle");
  assert.equal((await move(a.id, reordered.json.rev, "root", "0")).status, 400);
  const moved = await move(c.id, c.rev, b.id, "V");
  assert.equal(moved.json.parentId, b.id);
  const fixed = (await call("POST", base, { body: cardBody("root", { capabilities: { canMove: false } }) })).json;
  assert.equal((await move(fixed.id, fixed.rev, b.id, "V")).json.type, "urn:chlorofil:problem:card-immovable");
  const closed = (await call("POST", base, { body: cardBody("root", { capabilities: { canAddChildren: false } }) })).json;
  assert.equal((await call("POST", base, { body: cardBody(closed.id) })).json.type, "urn:chlorofil:problem:parent-closed");
  const rootMove = await call("POST", `${base}/root/move`, { body: { newParentId: b.id, orderKey: "V" }, headers: { "If-Match": "*" } });
  assert.equal(rootMove.json.type, "urn:chlorofil:problem:root-immutable");
});

test("schemas: published type rules apply to creates", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const schemas = await call("GET", `/workspaces/${ws}/schemas`);
  assert.equal(schemas.status, 200);
  const info = { types: { board: { acceptsChildren: ["note"], maxChildren: 1 }, settings: { singleton: true } } };
  const put = await call("PUT", `/workspaces/${ws}/schemas`, { body: info, headers: { "If-Match": schemas.headers.get("etag") } });
  assert.equal(put.status, 200, put.text);
  const base = `/workspaces/${ws}/cards`;
  const board = (await call("POST", base, { body: cardBody("root", { type: "board" }) })).json;
  assert.equal((await call("POST", base, { body: cardBody(board.id, { type: "task" }) })).json.type, "urn:chlorofil:problem:type-not-accepted");
  assert.equal((await call("POST", base, { body: cardBody(board.id) })).status, 201);
  assert.equal((await call("POST", base, { body: cardBody(board.id) })).json.type, "urn:chlorofil:problem:parent-full");
  assert.equal((await call("POST", base, { body: cardBody("root", { type: "settings" }) })).status, 201);
  assert.equal((await call("POST", base, { body: cardBody("root", { type: "settings" }) })).json.type, "urn:chlorofil:problem:singleton-exists");
});

test("history, export and import", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const base = `/workspaces/${ws}/cards`;
  const card = (await call("POST", base, { body: cardBody("root") })).json;
  await call("PATCH", `${base}/${card.id}`, { body: { title: "v2" }, type: merge, headers: { "If-Match": JSON.stringify(card.rev) } });
  const history = (await call("GET", `${base}/${card.id}/history`)).json;
  assert.deepEqual(history.items.map((v) => v.record.title), ["v2", "Note"]);
  assert.equal((await call("GET", `${base}/${card.id}/history?cursor=bogus`)).status, 400);

  const exported = await call("GET", `/workspaces/${ws}/export`);
  assert.equal(exported.status, 200);
  const file = exported.json;
  assert.equal(file.tree.children[0].title, "v2");
  file.tree.children[0].title = "imported";
  const etag = (await call("GET", `/workspaces/${ws}/document`)).headers.get("etag");
  assert.equal((await call("POST", `/workspaces/${ws}/import`, { body: file })).status, 428);
  const imported = await call("POST", `/workspaces/${ws}/import`, { body: file, headers: { "If-Match": etag } });
  assert.ok([200, 202].includes(imported.status), imported.text);
  if (imported.status === 202) {
    let job;
    for (let i = 0; i < 50; i++) {
      job = (await call("GET", `/jobs/${imported.json.id}`)).json;
      if (job.status !== "queued" && job.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(job.status, "succeeded", JSON.stringify(job));
  }
  const after = (await call("GET", `/workspaces/${ws}/document`)).json;
  assert.equal(after.tree.children[0].title, "imported");
});

test("listWorkspaces pages by cursor without repeats when workspaces change between pages", async (t) => {
  const { call } = await start(t);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await workspace(call, `W${i}`));
  ids.sort();
  const first = (await call("GET", "/workspaces?limit=2")).json;
  assert.deepEqual(first.items.map((w) => w.id), ids.slice(0, 2));
  assert.equal(first.next, ids[1]);
  await call("DELETE", `/workspaces/${ids[0]}`);
  const second = (await call("GET", `/workspaces?limit=2&cursor=${first.next}`)).json;
  assert.deepEqual(second.items.map((w) => w.id), ids.slice(2, 4));
  const last = (await call("GET", `/workspaces?limit=2&cursor=${second.next}`)).json;
  assert.deepEqual(last.items.map((w) => w.id), ids.slice(4));
  assert.equal(last.next, null);
  assert.equal((await call("GET", "/workspaces?limit=0")).status, 400);
  assert.equal((await call("GET", "/workspaces")).json.items.length, 4);
});

test("tiles: shape and spans per breakpoint ride the card; malformed tiles are 400 on every write", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const base = `/workspaces/${ws}/cards`;
  const tile = { cols: 2, rows: 1, shape: "pill", bp: { sm: { cols: 1, rows: 1 }, "wide-2": { cols: 4, rows: 2 } } };
  const card = cardBody("root", { tile });
  const created = await call("POST", base, { body: card });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.json.tile, tile);
  const seventeen = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`b${i}`, { cols: 1, rows: 1 }]));
  const bad = [
    { cols: 2, rows: 1, shape: "star" },
    { cols: 2, rows: 1, bp: { Small: { cols: 1, rows: 1 } } },
    { cols: 2, rows: 1, bp: { sm: { cols: 7, rows: 1 } } },
    { cols: 2, rows: 1, bp: { sm: { cols: 1, rows: 1, shape: "rect" } } },
    { cols: 2, rows: 1, bp: seventeen },
  ];
  for (const each of bad) {
    const res = await call("POST", base, { body: cardBody("root", { tile: each }) });
    assert.deepEqual([res.status, res.json.errors[0].pointer], [400, "/tile"], JSON.stringify(each));
  }
  const patched = await call("PATCH", `${base}/${card.id}`, {
    type: merge,
    headers: { "If-Match": created.headers.get("etag") },
    body: { tile: { cols: 1, rows: 1, shape: "circle" } },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.deepEqual(patched.json.tile, { ...tile, cols: 1, rows: 1, shape: "circle" });
  const cleared = await call("PATCH", `${base}/${card.id}`, {
    type: merge,
    headers: { "If-Match": patched.headers.get("etag") },
    body: { tile: null },
  });
  assert.equal(cleared.json.tile, undefined);

  const tree = { id: "root", type: "container", title: "Tiles", autoTitle: false, data: {}, children: [node(uuid(), { tile: bad[0] })] };
  const put = await call("PUT", `/workspaces/${uuid()}/document`, { headers: { "If-None-Match": "*" }, body: { tree } });
  assert.equal(put.status, 400, put.text);
  tree.children[0].tile = tile;
  const good = await call("PUT", `/workspaces/${uuid()}/document`, { headers: { "If-None-Match": "*" }, body: { tree } });
  assert.equal(good.status, 201, good.text);
});

test("cards: a closed dock card takes its tabs (links) on a create, a move and a push, and nothing else", async (t) => {
  const { call } = await start(t);
  const ws = await workspace(call);
  const base = `/workspaces/${ws}/cards`;
  const closed = { capabilities: { canAddChildren: false } };
  const target = (await call("POST", base, { body: cardBody("root") })).json;
  const tab = (parentId) => cardBody(parentId, { type: "link", title: "Link", data: { targetId: target.id } });
  const dock = (await call("POST", base, { body: cardBody("root", { type: "dock", title: "Dock", ...closed }) })).json;
  assert.equal((await call("POST", base, { body: tab(dock.id) })).status, 201);
  const loose = (await call("POST", base, { body: tab("root") })).json;
  const moved = await call("POST", `${base}/${loose.id}/move`, {
    body: { newParentId: dock.id, orderKey: "W" },
    headers: { "If-Match": JSON.stringify(loose.rev) },
  });
  assert.equal(moved.status, 200);
  const record = tab(dock.id);
  const pushed = await call("POST", `/workspaces/${ws}/sync/push`, {
    body: { mutations: [{ mutationId: uuid(), baseRev: null, record }] },
  });
  assert.deepEqual([pushed.json.applied.length, pushed.json.rejected], [1, []]);
  assert.equal((await call("POST", base, { body: cardBody(dock.id) })).json.type, "urn:chlorofil:problem:parent-closed");
  const vault = (await call("POST", base, { body: cardBody("root", { type: "vault", ...closed }) })).json;
  assert.equal((await call("POST", base, { body: tab(vault.id) })).json.type, "urn:chlorofil:problem:parent-closed");
});
