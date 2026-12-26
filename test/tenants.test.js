/** Tenants (L1) and their members (L4): the users file's tenants, scoping, tenant admins, persistence. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { start, tempDir, usersFile, uuid } from "./helpers.js";

const merge = "application/merge-patch+json";

const TENANTS = {
  acme: { name: "Acme", members: { ana: "admin", ben: "member" } },
  globex: { members: { ana: "member", cy: "admin" } },
};

async function server(t, env = {}) {
  const file = await usersFile(t, ["ana", "ben", "cy", "dee"], {}, TENANTS);
  return start(t, { API_USERS_FILE: file, ...env });
}

const note = () => ({ id: uuid(), parentId: "root", orderKey: "V", type: "note", title: "N", autoTitle: false, data: {} });
const ids = (res) => res.json.items.map((w) => w.id).sort();

test("tenants: the users file's tenants, GET /me, scoped lists and creates, tenant admins, renames", async (t) => {
  const { call } = await server(t);
  assert.equal((await call("GET", "/capabilities")).json.features.tenantCreate, true);
  assert.deepEqual((await call("GET", "/me", { user: "ana" })).json.tenants, [
    { id: "acme", name: "Acme", role: "admin" },
    { id: "globex", name: "Globex", role: "member" },
  ]);
  assert.deepEqual((await call("GET", "/me", { user: "dee" })).json.tenants, [{ id: "default", name: "Default", role: "member" }]);

  const list = (await call("GET", "/tenants", { user: "ana" })).json;
  assert.deepEqual([list.items.map((x) => [x.id, x.role]), list.next], [[["acme", "admin"], ["globex", "member"]], null]);
  const first = (await call("GET", "/tenants?limit=1", { user: "ana" })).json;
  assert.deepEqual(first.items.map((x) => x.id), ["acme"]);
  const second = (await call("GET", `/tenants?limit=1&cursor=${encodeURIComponent(first.next)}`, { user: "ana" })).json;
  assert.deepEqual([second.items.map((x) => x.id), second.next], [["globex"], null]);
  assert.equal((await call("GET", "/tenants?limit=0", { user: "ana" })).status, 400);

  const acme = await call("GET", "/tenants/acme", { user: "ben" });
  assert.equal(acme.status, 200);
  assert.equal(acme.headers.get("etag"), JSON.stringify(acme.json.rev));
  assert.equal(acme.json.role, "member");
  for (const id of ["acme", "nope"]) {
    const refused = await call("GET", `/tenants/${id}`, { user: "cy" });
    assert.deepEqual([refused.status, refused.json.type], [403, "urn:chlorofil:problem:not-member"]);
  }

  const unscoped = await call("POST", "/workspaces", { user: "ana", body: { id: uuid(), title: "Where" } });
  assert.deepEqual([unscoped.status, unscoped.json.type], [400, "urn:chlorofil:problem:tenant-required"]);
  const anaWs = uuid();
  const created = await call("POST", "/workspaces", { user: "ana", body: { id: anaWs, title: "Plans", tenantId: "acme" } });
  assert.equal(created.status, 201);
  assert.deepEqual([created.json.tenantId, created.json.rootType, created.json.role], ["acme", "container", "owner"]);
  const foreign = await call("POST", "/workspaces", { user: "ben", body: { id: uuid(), title: "X", tenantId: "globex" } });
  assert.deepEqual([foreign.status, foreign.json.type], [403, "urn:chlorofil:problem:not-member"]);
  const benWs = uuid();
  const board = await call("POST", "/workspaces", { user: "ben", body: { id: benWs, title: "Board", rootType: "board" } });
  assert.deepEqual([board.status, board.json.tenantId, board.json.rootType], [201, "acme", "board"]);
  assert.equal((await call("GET", `/workspaces/${benWs}/cards/root`, { user: "ben" })).json.records[0].type, "board");
  assert.equal((await call("POST", "/workspaces", { user: "ben", body: { id: benWs, title: "Board", rootType: "board" } })).status, 200);
  assert.equal((await call("POST", "/workspaces", { user: "ben", body: { id: benWs, title: "Board" } })).status, 409);
  assert.equal((await call("POST", "/workspaces", { user: "ben", body: { id: uuid(), title: "B", rootType: "" } })).status, 400);
  const cyWs = uuid();
  assert.equal((await call("POST", "/workspaces", { user: "cy", body: { id: cyWs, title: "HQ" } })).json.tenantId, "globex");

  assert.deepEqual(ids(await call("GET", "/workspaces?tenant=acme", { user: "ana" })), [anaWs, benWs].sort());
  assert.deepEqual(ids(await call("GET", "/workspaces?tenant=acme", { user: "ben" })), [benWs]);
  assert.deepEqual(ids(await call("GET", "/workspaces?tenant=globex", { user: "ana" })), []);
  assert.deepEqual(ids(await call("GET", "/workspaces", { user: "ana" })), [anaWs, benWs].sort());
  assert.equal((await call("GET", "/workspaces?tenant=globex", { user: "ben" })).json.type, "urn:chlorofil:problem:not-member");
  assert.equal((await call("GET", "/workspaces?tenant=", { user: "ben" })).status, 400);
  const listed = (await call("GET", "/workspaces?tenant=acme", { user: "ana" })).json.items.find((w) => w.id === benWs);
  assert.deepEqual([listed.role, listed.rootType], ["owner", "board"]);

  const perms = (await call("GET", `/workspaces/${benWs}/cards/root/permissions`, { user: "ana" })).json;
  assert.deepEqual([perms.role, perms.source], ["owner", { kind: "tenant-admin" }]);
  assert.equal((await call("POST", `/workspaces/${benWs}/cards`, { user: "ana", body: note() })).status, 201);
  assert.equal((await call("GET", `/workspaces/${anaWs}`, { user: "ben" })).status, 404);
  assert.equal((await call("GET", `/workspaces/${cyWs}`, { user: "ana" })).status, 404);

  const etag = acme.headers.get("etag");
  const rename = (user, headers, body = { name: "Acme Corp" }) =>
    call("PATCH", "/tenants/acme", { user, body, type: merge, headers });
  assert.equal((await rename("ana", {})).status, 428);
  assert.equal((await rename("ana", { "If-Match": '"stale"' })).status, 412);
  assert.equal((await call("PATCH", "/tenants/acme", { user: "ana", body: { name: "X" }, headers: { "If-Match": etag } })).status, 415);
  assert.equal((await rename("ben", { "If-Match": etag })).json.type, "urn:chlorofil:problem:forbidden");
  assert.equal((await rename("ana", { "If-Match": etag }, { name: "" })).status, 400);
  const renamed = await rename("ana", { "If-Match": etag });
  assert.deepEqual([renamed.status, renamed.json.name], [200, "Acme Corp"]);
  assert.notEqual(renamed.headers.get("etag"), etag);
  assert.equal((await call("GET", "/me", { user: "ben" })).json.tenants[0].name, "Acme Corp");
});

test("members: list by name, add by user or email, change roles, last admin, removal drops grants and links", async (t) => {
  const { call } = await server(t);
  const members = async (user = "ana") =>
    (await call("GET", "/tenants/acme/members", { user })).json.items.map((m) => [m.userId, m.role]);
  assert.deepEqual(await members("ben"), [["ana", "admin"], ["ben", "member"]]);
  assert.equal((await call("GET", "/tenants/acme/members", { user: "cy" })).status, 403);

  const add = (body, user = "ana") => call("POST", "/tenants/acme/members", { user, body });
  assert.equal((await add({ principal: { kind: "user", id: "cy" }, role: "member" }, "ben")).json.type, "urn:chlorofil:problem:forbidden");
  assert.equal((await add({ principal: { kind: "group", id: "crew" }, role: "member" })).status, 400);
  assert.equal((await add({ principal: { kind: "user", id: "cy" }, role: "owner" })).status, 400);
  assert.equal((await add({ principal: { kind: "email", email: "not-an-address" }, role: "member" })).status, 400);
  const cy = await add({ principal: { kind: "user", id: "cy" }, role: "member" });
  assert.deepEqual([cy.status, cy.json.userId, cy.json.name, cy.json.email, cy.json.role], [201, "cy", "CY", "cy@example.com", "member"]);
  assert.ok(cy.json.addedAt);
  assert.equal((await add({ principal: { kind: "user", id: "cy" }, role: "admin" })).json.role, "admin");
  assert.equal((await add({ principal: { kind: "email", email: "DEE@example.com" }, role: "member" })).json.userId, "dee");
  const invite = await add({ principal: { kind: "email", email: "New.Person@example.com" }, role: "member" });
  assert.deepEqual([invite.json.userId, invite.json.email], ["new.person@example.com", "New.Person@example.com"]);
  const all = ["ana", "ben", "cy", "dee", "new.person@example.com"];
  assert.deepEqual((await members()).map(([u]) => u), all);
  const paged = [];
  let cursor = null;
  do {
    const query = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const got = (await call("GET", `/tenants/acme/members?limit=2${query}`, { user: "ana" })).json;
    paged.push(...got.items.map((m) => m.userId));
    cursor = got.next;
  } while (cursor !== null);
  assert.deepEqual(paged, all);

  const patch = (userId, body, type = merge) =>
    call("PATCH", `/tenants/acme/members/${encodeURIComponent(userId)}`, { user: "ana", body, type });
  assert.equal((await patch("ben", { role: "admin" }, "application/json")).status, 415);
  assert.equal((await patch("zed", { role: "admin" })).status, 404);
  assert.equal((await patch("ben", { role: "boss" })).status, 400);
  assert.equal((await patch("cy", { role: "member" })).json.role, "member");
  const last = await patch("ana", { role: "member" });
  assert.deepEqual([last.status, last.json.type], [409, "urn:chlorofil:problem:last-admin"]);
  assert.equal((await add({ principal: { kind: "user", id: "ana" }, role: "member" })).status, 409);
  assert.equal((await call("DELETE", "/tenants/acme/members/ana", { user: "ana" })).status, 409);
  assert.equal((await call("DELETE", "/tenants/acme/members/zed", { user: "ana" })).status, 404);
  assert.equal((await call("DELETE", "/tenants/acme/members/cy", { user: "ben" })).status, 403);

  const ws = uuid();
  await call("POST", "/workspaces", { user: "ana", body: { id: ws, title: "Shared", tenantId: "acme" } });
  const card = (await call("POST", `/workspaces/${ws}/cards`, { user: "ana", body: note() })).json;
  const grant = { principal: { kind: "user", id: "ben" }, role: "editor" };
  assert.equal((await call("POST", `/workspaces/${ws}/cards/root/grants`, { user: "ana", body: grant })).status, 201);
  const link = (await call("POST", `/workspaces/${ws}/cards/${card.id}/links`, { user: "ana", body: { role: "viewer" } })).json;
  assert.equal((await call("POST", `/links/${link.token}`, { user: "ben" })).status, 200);
  const benWs = uuid();
  assert.equal((await call("POST", "/workspaces", { user: "ben", body: { id: benWs, title: "Mine" } })).status, 201);
  assert.equal((await call("DELETE", "/tenants/acme/members/ben", { user: "ana" })).status, 204);
  assert.deepEqual((await members()).map(([u]) => u), ["ana", "cy", "dee", "new.person@example.com"]);
  const grants = (await call("GET", `/workspaces/${ws}/cards/root/grants`, { user: "ana" })).json.items;
  assert.deepEqual(grants.map((g) => g.principal.id), ["ana"]);
  assert.equal((await call("GET", `/workspaces/${ws}`, { user: "ben" })).status, 404);
  assert.equal((await call("GET", `/workspaces/${benWs}`, { user: "ben" })).status, 404);
  assert.equal((await call("GET", `/workspaces/${benWs}`, { user: "ana" })).json.role, "owner");
  assert.deepEqual((await call("GET", "/me", { user: "ben" })).json.tenants, []);
  const homeless = await call("POST", "/workspaces", { user: "ben", body: { id: uuid(), title: "Again" } });
  assert.equal(homeless.json.type, "urn:chlorofil:problem:not-member");
});

test("tenantCreate: POST /tenants makes the caller its admin; off by default without auth", async (t) => {
  const { call } = await server(t);
  assert.equal((await call("POST", "/tenants", { user: "dee", body: { name: "" } })).status, 400);
  const made = await call("POST", "/tenants", { user: "dee", body: { name: "Initech" } });
  assert.equal(made.status, 201);
  assert.equal(made.headers.get("location"), `/tenants/${made.json.id}`);
  assert.equal(made.headers.get("etag"), JSON.stringify(made.json.rev));
  assert.deepEqual([made.json.name, made.json.role], ["Initech", "admin"]);
  const mine = (await call("GET", "/me", { user: "dee" })).json.tenants;
  assert.deepEqual(mine.map((x) => [x.name, x.role]), [["Default", "member"], ["Initech", "admin"]]);
  const unscoped = await call("POST", "/workspaces", { user: "dee", body: { id: uuid(), title: "W" } });
  assert.equal(unscoped.json.type, "urn:chlorofil:problem:tenant-required");
  const crew = (await call("GET", `/tenants/${made.json.id}/members`, { user: "dee" })).json.items;
  assert.deepEqual(crew.map((m) => [m.userId, m.role]), [["dee", "admin"]]);

  const anonymous = await start(t);
  assert.equal((await anonymous.call("GET", "/capabilities")).json.features.tenantCreate, false);
  assert.equal((await anonymous.call("POST", "/tenants", { body: { name: "Nope" } })).status, 501);
  const solo = (await anonymous.call("GET", "/tenants")).json.items;
  assert.deepEqual(solo.map((x) => [x.id, x.role]), [["default", "admin"]]);
  assert.equal((await anonymous.call("POST", "/workspaces", { body: { id: uuid(), title: "Solo" } })).json.tenantId, "default");
  assert.equal((await anonymous.call("GET", "/me")).status, 501);

  const opted = await start(t, { API_FEATURES: "tenantCreate" });
  assert.equal((await opted.call("POST", "/tenants", { body: { name: "Second" } })).status, 201);
  const ambiguous = await opted.call("POST", "/workspaces", { body: { id: uuid(), title: "W" } });
  assert.equal(ambiguous.json.type, "urn:chlorofil:problem:tenant-required");
  assert.equal((await opted.call("GET", "/workspaces?tenant=default")).status, 200);
});

test("tenants persist; the users file applies only what changed; workspaces from before tenants join default", async (t) => {
  const db = join(await tempDir(t), "db.sqlite");
  const v1 = await usersFile(t, ["ana", "ben"], {}, { acme: { name: "Acme", members: { ana: "admin" } } });
  const first = await start(t, { API_USERS_FILE: v1 }, db);
  assert.deepEqual((await first.call("GET", "/me", { user: "ben" })).json.tenants.map((x) => x.id), ["default"]);
  const etag = (await first.call("GET", "/tenants/acme", { user: "ana" })).headers.get("etag");
  const renamed = await first.call("PATCH", "/tenants/acme", {
    user: "ana",
    type: merge,
    headers: { "If-Match": etag },
    body: { name: "Acme Corp" },
  });
  assert.equal(renamed.status, 200);
  const add = (principal, role) => first.call("POST", "/tenants/acme/members", { user: "ana", body: { principal, role } });
  assert.equal((await add({ kind: "user", id: "ben" }, "member")).status, 201);
  assert.equal((await add({ kind: "email", email: "zoe@example.com" }, "admin")).status, 201);
  const ws = uuid();
  assert.equal((await first.call("POST", "/workspaces", { user: "ana", body: { id: ws, title: "Kept" } })).status, 201);
  await first.stop();

  const members = async (s, user = "ana") =>
    (await s.call("GET", "/tenants/acme/members", { user })).json.items.map((m) => [m.userId, m.role]);
  const second = await start(t, { API_USERS_FILE: v1 }, db);
  assert.equal((await second.call("GET", "/tenants/acme", { user: "ana" })).json.name, "Acme Corp");
  assert.deepEqual(await members(second), [["ana", "admin"], ["ben", "member"], ["zoe@example.com", "admin"]]);
  assert.equal((await second.call("GET", `/workspaces/${ws}`, { user: "ana" })).json.tenantId, "acme");
  await second.stop();

  const v2 = await usersFile(t, ["ana", "ben", "zoe"], {}, { acme: { name: "Acme", members: { ana: "admin", ben: "admin" } } });
  const third = await start(t, { API_USERS_FILE: v2 }, db);
  assert.equal((await third.call("GET", "/tenants/acme", { user: "zoe" })).json.name, "Acme Corp");
  assert.deepEqual(await members(third, "zoe"), [["ana", "admin"], ["ben", "admin"], ["zoe", "admin"]]);
  assert.deepEqual((await third.call("GET", "/me", { user: "zoe" })).json.tenants.map((x) => x.id), ["acme"]);
  await third.stop();

  const legacy = new DatabaseSync(db);
  legacy.exec(`UPDATE workspaces SET meta = json_remove(meta, '$.tenantId');
    DELETE FROM tenant_members; DELETE FROM tenants;
    UPDATE server_state SET state = json_remove(state, '$.provisioned');`);
  legacy.close();
  const before = await usersFile(t, ["ana", "ben"]);
  const fourth = await start(t, { API_USERS_FILE: before }, db);
  const got = (await fourth.call("GET", `/workspaces/${ws}`, { user: "ana" })).json;
  assert.deepEqual([got.tenantId, got.title, got.role], ["default", "Kept", "owner"]);
  assert.deepEqual((await fourth.call("GET", "/me", { user: "ana" })).json.tenants, [{ id: "default", name: "Default", role: "member" }]);
  await fourth.stop();
  const saved = new DatabaseSync(db);
  assert.equal(JSON.parse(saved.prepare("SELECT meta FROM workspaces WHERE id = ?").get(ws).meta).tenantId, "default");
  saved.close();
});
