/**
 * The dock card and the bins in the placement and delete rules (chlorofil#31 to #34, spec 01-model §3, §4, §6,
 * 02-card-types §4), the same cases as the framework's contractFake tests, mostly through sync push.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { start, uuid } from "./helpers.js";

const record = (id, parentId, extra = {}) => ({
  id,
  parentId,
  orderKey: "V",
  type: "note",
  title: "Note",
  autoTitle: false,
  data: {},
  ...extra,
});
const archived = (from) => ({ binned: { bin: "archive", from, index: 0, at: "2026-12-27T00:00:00.000Z" } });

/** A workspace and a push of one record at a time; the result is "applied" or the problem's slug. */
async function setup(t, types) {
  const { call } = await start(t);
  const ws = uuid();
  assert.equal((await call("POST", "/workspaces", { body: { id: ws, title: "Bins" } })).status, 201);
  if (types) {
    const schemas = await call("GET", `/workspaces/${ws}/schemas`);
    const put = await call("PUT", `/workspaces/${ws}/schemas`, { body: { types }, headers: { "If-Match": schemas.headers.get("etag") } });
    assert.equal(put.status, 200, put.text);
  }
  const revs = new Map();
  const push = async (r) => {
    const res = await call("POST", `/workspaces/${ws}/sync/push`, {
      body: { mutations: [{ mutationId: uuid(), baseRev: revs.get(r.id) ?? null, record: r }] },
    });
    const applied = res.json.applied?.[0];
    if (applied) {
      revs.set(r.id, applied.rev);
      return "applied";
    }
    return res.json.rejected?.[0]?.problem.type.replace("urn:chlorofil:problem:", "") ?? `status ${res.status}`;
  };
  return { call, ws, push };
}

test("#31: the dock card is created under a closed root and deleted with its last tab, despite canDelete false", async (t) => {
  const { call, ws, push } = await setup(t);
  const root = await call("GET", `/workspaces/${ws}/cards/root?depth=0`);
  const closed = await call("PATCH", `/workspaces/${ws}/cards/root`, {
    body: { capabilities: { canAddChildren: false } },
    type: "application/merge-patch+json",
    headers: { "If-Match": root.headers.get("etag") },
  });
  assert.equal(closed.status, 200, closed.text);
  const dock = uuid();
  const link = uuid();
  const caps = { canAddChildren: false, canDelete: false };
  assert.equal(await push(record(dock, "root", { type: "dock", title: "Dock", capabilities: caps })), "applied");
  assert.equal(await push(record(link, dock, { type: "link", title: "Link", data: { targetId: dock } })), "applied");
  assert.equal(await push(record(uuid(), "root")), "parent-closed");
  assert.equal(await push({ id: link, deleted: true }), "applied");
  assert.equal(await push({ id: dock, deleted: true }), "applied");
  const root2 = await call("GET", `/workspaces/${ws}/cards/root?depth=0`);
  const open = await call("PATCH", `/workspaces/${ws}/cards/root`, {
    body: { capabilities: { canAddChildren: true } },
    type: "application/merge-patch+json",
    headers: { "If-Match": root2.headers.get("etag") },
  });
  assert.equal(open.status, 200, open.text);
  const kept = uuid();
  assert.equal(await push(record(kept, "root", { capabilities: { canDelete: false } })), "applied");
  assert.equal(await push({ id: kept, deleted: true }), "card-undeletable");
});

test("#32: archive and restore are not moves", async (t) => {
  const { push } = await setup(t, { shelf: { acceptsChildren: ["folder"] } });
  const owner = uuid();
  const nested = uuid();
  const fixed = uuid();
  const kept = uuid();
  const immovable = { capabilities: { canMove: false } };
  const staying = { capabilities: { canMoveOut: false } };
  assert.equal(await push(record(owner, "root", { type: "shelf", title: "Owner" })), "applied");
  assert.equal(await push(record(nested, owner, { type: "folder", title: "Nested" })), "applied");
  assert.equal(await push(record(fixed, nested, immovable)), "applied");
  assert.equal(await push(record(kept, nested, staying)), "applied");
  assert.equal(await push(record(owner, "root", { type: "shelf", title: "Owner", capabilities: { canAddChildren: false } })), "applied");
  assert.equal(await push(record(fixed, owner, { ...immovable, ...archived(nested) })), "applied");
  assert.equal(await push(record(kept, owner, { ...staying, ...archived(nested) })), "applied");
  assert.equal(await push(record(fixed, nested, immovable)), "applied");
  assert.equal(await push(record(kept, owner, staying)), "parent-closed");
  const loose = uuid();
  assert.equal(await push(record(loose, "root", immovable)), "applied");
  assert.equal(await push(record(loose, nested, immovable)), "card-immovable");
});

test("#33: archived cards do not count towards maxChildren, maxPerParent and singleton", async (t) => {
  const { push } = await setup(t, { folder: { maxChildren: 2 }, vault: { maxPerParent: 1 }, solo: { singleton: true } });
  const owner = uuid();
  const [a, b, c] = [uuid(), uuid(), uuid()];
  assert.equal(await push(record(owner, "root", { type: "folder", title: "Owner" })), "applied");
  assert.equal(await push(record(a, owner)), "applied");
  assert.equal(await push(record(b, owner)), "applied");
  assert.equal(await push(record(c, owner)), "parent-full");
  assert.equal(await push(record(b, owner, archived(owner))), "applied");
  assert.equal(await push(record(c, owner)), "applied");

  const box = uuid();
  const vault = { type: "vault", title: "Vault" };
  const [v1, v2] = [uuid(), uuid()];
  assert.equal(await push(record(box, "root", { type: "box", title: "Box" })), "applied");
  assert.equal(await push(record(v1, box, vault)), "applied");
  assert.equal(await push(record(v2, box, vault)), "parent-full");
  assert.equal(await push(record(v1, box, { ...vault, ...archived(box) })), "applied");
  assert.equal(await push(record(v2, box, vault)), "applied");

  const solo = { type: "solo", title: "Solo" };
  const [s1, s2] = [uuid(), uuid()];
  assert.equal(await push(record(s1, box, solo)), "applied");
  assert.equal(await push(record(s2, box, solo)), "singleton-exists");
  assert.equal(await push(record(s1, box, { ...solo, ...archived(box) })), "applied");
  assert.equal(await push(record(s2, box, solo)), "applied");
  assert.equal(await push(record(s1, box, solo)), "singleton-exists");
});

test("#34: an archived canDelete false card is deleted, on a push and over HTTP", async (t) => {
  const { call, ws, push } = await setup(t);
  const owner = uuid();
  const card = uuid();
  const undeletable = { capabilities: { canDelete: false } };
  assert.equal(await push(record(owner, "root", { type: "folder", title: "Owner" })), "applied");
  assert.equal(await push(record(card, owner, undeletable)), "applied");
  assert.equal(await push({ id: card, deleted: true }), "card-undeletable");
  assert.equal(await push(record(card, owner, { ...undeletable, ...archived(owner) })), "applied");
  assert.equal(await push({ id: card, deleted: true }), "applied");
  const other = uuid();
  const made = await call("POST", `/workspaces/${ws}/cards`, { body: record(other, owner, { ...undeletable, ...archived(owner) }) });
  assert.equal(made.status, 201, made.text);
  const deleted = await call("DELETE", `/workspaces/${ws}/cards/${other}`, { headers: { "If-Match": made.headers.get("etag") } });
  assert.equal(deleted.status, 200, deleted.text);
});
