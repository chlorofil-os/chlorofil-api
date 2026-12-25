/** L0: capabilities, document GET/PUT, preconditions, persistence across restarts. */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { node, start, tempDir, uuid } from "./helpers.js";

const root = (extra = {}) => node("root", { type: "card", title: "Home", ...extra });
const doc = () => ({
  tree: root({ children: [node(uuid(), { type: "counter", data: { count: 2 } })] }),
  ui: { theme: "dark" },
  meta: { tool: "workspace.card.create", caller: "ui" },
});
const create = { "If-None-Match": "*" };

test("anonymous capabilities advertise L0-L3 and L5; unadvertised levels answer 501", async (t) => {
  const { call } = await start(t);
  const caps = (await call("GET", "/capabilities")).json;
  assert.deepEqual(caps.levels, ["L0", "L1", "L2", "L3", "L5"]);
  assert.deepEqual(caps.auth, [{ type: "none" }]);
  assert.equal(caps.features.notifications, false);
  assert.equal(caps.features.history, true);
  const ws = uuid();
  assert.equal((await call("GET", `/workspaces/${ws}/document`)).status, 404);
  assert.equal((await call("GET", `/workspaces/${ws}/cards/root/permissions`)).status, 501);
  assert.equal((await call("GET", "/me")).status, 501);
  const onlyL0 = await start(t, { API_LEVELS: "L0" });
  assert.equal((await onlyL0.call("GET", "/workspaces")).status, 501);
});

test("document survives a restart with ETag, ui and data; meta is never stored", async (t) => {
  const file = join(await tempDir(t), "db.sqlite");
  const path = `/workspaces/${uuid()}/document`;
  const first = await start(t, {}, file);
  const body = doc();
  const saved = await first.call("PUT", path, { body, headers: create });
  assert.equal(saved.status, 201);
  const tag = saved.headers.get("etag");
  assert.equal(tag, JSON.stringify(saved.json.rev));
  await first.stop();
  const second = await start(t, {}, file);
  const got = await second.call("GET", path);
  assert.equal(got.headers.get("etag"), tag);
  assert.deepEqual(got.json.ui, body.ui);
  assert.equal(got.json.meta, undefined);
  assert.deepEqual(got.json.tree.children[0].data, { count: 2 });
  assert.ok(Date.parse(got.json.tree.createdAt));
  const poll = await second.call("GET", path, { headers: { "If-None-Match": tag } });
  assert.equal(poll.status, 304);
  assert.equal(poll.headers.get("etag"), tag);
  assert.equal(poll.text, "");
  assert.equal((await second.call("GET", path, { headers: { "If-None-Match": `"x", W/${tag}` } })).status, 304);
  assert.equal((await second.call("GET", path, { headers: { "If-None-Match": "*" } })).status, 200);
});

test("only one writer advances a revision; preconditions are enforced", async (t) => {
  const { call } = await start(t);
  const path = `/workspaces/${uuid()}/document`;
  assert.equal((await call("PUT", path, { body: doc() })).status, 428);
  const missing = await call("PUT", path, { body: doc(), headers: { "If-Match": '"missing"' } });
  assert.equal(missing.status, 412);
  assert.equal(missing.json.currentRev, null);
  const created = await call("PUT", path, { body: doc(), headers: create });
  assert.equal((await call("PUT", path, { body: doc(), headers: create })).status, 412);
  const headers = { "If-Match": created.headers.get("etag") };
  const writes = await Promise.all(
    ["A", "B"].map((title) => call("PUT", path, { body: { tree: root({ title }) }, headers })),
  );
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 412]);
  const winner = writes.findIndex((r) => r.ok);
  assert.equal(writes[1 - winner].json.currentRev, writes[winner].json.rev);
  const got = await call("GET", path);
  assert.equal(got.json.tree.title, ["A", "B"][winner]);
  assert.equal((await call("PUT", path, { body: doc(), headers: { "If-Match": "W/" + got.headers.get("etag") } })).status, 412);
});

test("invalid documents answer Problem Details and store nothing", async (t) => {
  const { call } = await start(t);
  const path = `/workspaces/${uuid()}/document`;
  const dup = uuid();
  for (const [body, status] of [
    ["{", 400],
    [{ tree: {} }, 400],
    [{ tree: root({ children: [node(dup), node(dup)] }) }, 409],
    [{ tree: root({ title: "x".repeat(201) }) }, 400],
    ["x".repeat(4194305), 413],
  ]) {
    const res = await call("PUT", path, { body, headers: create });
    assert.equal(res.status, status, JSON.stringify(res.json));
    assert.equal(res.headers.get("content-type"), "application/problem+json");
    assert.equal(res.json.status, status);
    assert.match(res.json.type, /^urn:chlorofil:problem:/);
  }
  assert.equal((await call("GET", path)).status, 404);
  assert.equal((await call("PUT", "/workspaces/not-a-uuid/document", { body: doc(), headers: create })).status, 400);
});

test("a document PUT derives card records and tombstones dropped cards (L1)", async (t) => {
  const { call } = await start(t);
  const ws = uuid();
  const path = `/workspaces/${ws}/document`;
  const a = uuid();
  const b = uuid();
  const first = await call("PUT", path, { body: { tree: root({ children: [node(a), node(b)] }) }, headers: create });
  const { checkpoint } = (await call("GET", `/workspaces/${ws}/sync/pull`)).json;
  const records = (await call("GET", `/workspaces/${ws}/cards/root?depth=1`)).json.records;
  assert.deepEqual(records.map((r) => r.id), ["root", a, b]);
  await call("PUT", path, { body: { tree: root({ children: [node(b)] }) }, headers: { "If-Match": first.headers.get("etag") } });
  assert.equal((await call("GET", `/workspaces/${ws}/cards/${a}`)).status, 404);
  const pulled = (await call("GET", `/workspaces/${ws}/sync/pull?checkpoint=${encodeURIComponent(checkpoint)}`)).json;
  assert.ok(pulled.changes.some((r) => r.id === a && r.deleted === true));
});
