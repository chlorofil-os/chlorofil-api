/** L2 and L3: pull, push (replay, conflicts), the SSE stream, and checkpoints across restarts. */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { sse, start, tempDir, uuid } from "./helpers.js";

const record = (id, extra = {}) => ({
  id,
  parentId: "root",
  orderKey: "V",
  type: "note",
  title: "Note",
  autoTitle: false,
  data: {},
  ...extra,
});

async function setup(call) {
  const ws = uuid();
  assert.equal((await call("POST", "/workspaces", { body: { id: ws, title: "Sync" } })).status, 201);
  return ws;
}

test("push applies, replays by mutationId, reports conflicts and rejections; pull pages", async (t) => {
  const { call } = await start(t);
  const ws = await setup(call);
  const push = (mutations) => call("POST", `/workspaces/${ws}/sync/push`, { body: { mutations } });
  const id = uuid();
  const m1 = { mutationId: uuid(), baseRev: null, record: record(id) };
  const first = await push([m1]);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.applied[0].id, id);
  const rev = first.json.applied[0].rev;
  const replay = await push([m1]);
  assert.deepEqual(replay.json.applied, first.json.applied);

  const stale = await push([{ mutationId: uuid(), baseRev: "stale", record: record(id, { title: "B" }) }]);
  assert.equal(stale.json.conflicts[0].current.id, id);
  const orphan = await push([{ mutationId: uuid(), baseRev: null, record: record(uuid(), { parentId: uuid() }) }]);
  assert.equal(orphan.json.rejected[0].problem.type, "urn:chlorofil:problem:parent-not-found");
  const updated = await push([{ mutationId: uuid(), baseRev: rev, record: record(id, { title: "C" }) }]);
  assert.equal(updated.json.applied.length, 1);
  assert.equal((await push([])).status, 400);

  const all = (await call("GET", `/workspaces/${ws}/sync/pull`)).json;
  assert.equal(all.hasMore, false);
  assert.ok(all.changes.some((r) => r.id === id && r.title === "C"));
  const page = (await call("GET", `/workspaces/${ws}/sync/pull?limit=1`)).json;
  assert.equal(page.changes.length, 1);
  assert.equal(page.hasMore, true);
  const after = (await call("GET", `/workspaces/${ws}/sync/pull?checkpoint=${encodeURIComponent(all.checkpoint)}`)).json;
  assert.deepEqual(after.changes, []);
  assert.equal((await call("GET", `/workspaces/${ws}/sync/pull?checkpoint=bogus`)).status, 410);

  const del = await push([{ mutationId: uuid(), baseRev: updated.json.applied[0].rev, record: { id, deleted: true } }]);
  assert.equal(del.json.applied[0].id, id);
  const tomb = (await call("GET", `/workspaces/${ws}/sync/pull?checkpoint=${encodeURIComponent(all.checkpoint)}`)).json;
  assert.deepEqual(tomb.changes.map((r) => [r.id, r.deleted]), [[id, true]]);
});

test("stream sends card events and resumes from Last-Event-ID; tickets work once", async (t) => {
  const { call, url } = await start(t);
  const ws = await setup(call);
  const streamUrl = `${url}/workspaces/${ws}/sync/stream`;
  const listening = sse(streamUrl, 1, 3000);
  await new Promise((r) => setTimeout(r, 150));
  const id = uuid();
  await call("POST", `/workspaces/${ws}/cards`, { body: record(id) });
  const live = await listening;
  assert.equal(live.status, 200);
  assert.equal(live.events[0].event, "card.upserted");
  assert.equal(live.events[0].data.data.id, id);
  assert.equal(live.events[0].data.specversion, "1.0");

  const checkpoint = live.events[0].id;
  const second = uuid();
  await call("POST", `/workspaces/${ws}/cards`, { body: record(second, { orderKey: "W" }) });
  const resumed = await sse(streamUrl, 1, 2000, { "Last-Event-ID": checkpoint });
  assert.deepEqual(resumed.events.map((e) => e.data.data.id), [second]);
  const reset = await sse(streamUrl, 1, 2000, { "Last-Event-ID": "x.1" });
  assert.equal(reset.events[0].event, "workspace.reset");

  const ticket = await call("POST", `/workspaces/${ws}/sync/stream-ticket`);
  assert.equal(ticket.status, 201);
  const withTicket = await sse(`${streamUrl}?ticket=${ticket.json.ticket}`, 0, 300);
  assert.equal(withTicket.status, 200);
  const reused = await sse(`${streamUrl}?ticket=${ticket.json.ticket}`, 0, 300);
  assert.equal(reused.status, 401);
});

test("revisions, checkpoints and replays survive a restart", async (t) => {
  const file = join(await tempDir(t), "db.sqlite");
  const first = await start(t, {}, file);
  const ws = await setup(first.call);
  const m = { mutationId: uuid(), baseRev: null, record: record(uuid()) };
  const pushed = await first.call("POST", `/workspaces/${ws}/sync/push`, { body: { mutations: [m] } });
  const pulled = (await first.call("GET", `/workspaces/${ws}/sync/pull`)).json;
  await first.stop();
  const second = await start(t, {}, file);
  const replay = await second.call("POST", `/workspaces/${ws}/sync/push`, { body: { mutations: [m] } });
  assert.deepEqual(replay.json.applied, pushed.json.applied);
  const again = await second.call("GET", `/workspaces/${ws}/sync/pull?checkpoint=${encodeURIComponent(pulled.checkpoint)}`);
  assert.equal(again.status, 200);
  assert.deepEqual(again.json.changes, []);
  const card = await second.call("GET", `/workspaces/${ws}/cards/${m.record.id}`);
  assert.equal(card.json.records[0].rev, pushed.json.applied[0].rev);
});
