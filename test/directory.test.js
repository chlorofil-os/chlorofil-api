/** Directory events on the user stream (feature directoryEvents) and deleted workspaces (410 workspace-gone). */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { sse, start, tempDir, usersFile, uuid } from "./helpers.js";

const merge = "application/merge-patch+json";

const TENANTS = {
  acme: { name: "Acme", members: { ana: "admin", ben: "member" } },
  globex: { members: { cy: "admin" } },
};

/** The directory events in `user`'s feed so far, replayed from its start, as `[type, data]`. */
async function directoryEvents(server, user) {
  const ticket = (await server.call("POST", "/me/stream-ticket", { user })).json.ticket;
  const { events } = await sse(`${server.url}/me/stream?ticket=${ticket}&lastEventId=s.0`, 1000, 800);
  return events
    .filter((e) => e.event === "directory.changed" || e.event === "membership.changed")
    .map((e) => [e.event, e.data.data]);
}

test("directory events: creates, retitles, deletes and renames re-list the tenant; role changes reach the user", async (t) => {
  const file = await usersFile(t, ["ana", "ben", "cy"], {}, TENANTS);
  const server = await start(t, { API_USERS_FILE: file });
  const { call } = server;
  assert.equal((await call("GET", "/capabilities")).json.features.directoryEvents, true);
  const one = uuid();
  assert.equal((await call("POST", "/workspaces", { user: "ana", body: { id: one, title: "One" } })).status, 201);
  const root = await call("GET", `/workspaces/${one}/cards/root`, { user: "ana" });
  const retitled = await call("PATCH", `/workspaces/${one}/cards/root`, {
    user: "ana",
    type: merge,
    headers: { "If-Match": root.headers.get("etag") },
    body: { title: "Uno" },
  });
  assert.equal(retitled.status, 200);
  const grant = { principal: { kind: "user", id: "ben" }, role: "editor" };
  assert.equal((await call("POST", `/workspaces/${one}/cards/root/grants`, { user: "ana", body: grant })).status, 201);
  const tenant = await call("GET", "/tenants/acme", { user: "ana" });
  const renamed = await call("PATCH", "/tenants/acme", {
    user: "ana",
    type: merge,
    headers: { "If-Match": tenant.headers.get("etag") },
    body: { name: "Acme Corp" },
  });
  assert.equal(renamed.status, 200);
  assert.equal((await call("DELETE", `/workspaces/${one}`, { user: "ana" })).status, 204);
  const two = uuid();
  assert.equal((await call("POST", "/workspaces", { user: "ana", body: { id: two, title: "Two" } })).status, 201);
  const promoted = await call("PATCH", "/tenants/acme/members/ben", { user: "ana", type: merge, body: { role: "admin" } });
  assert.equal(promoted.status, 200);
  assert.equal((await call("DELETE", "/tenants/acme/members/ben", { user: "ana" })).status, 204);

  const acme = { tenantId: "acme" };
  assert.deepEqual(await directoryEvents(server, "ben"), [
    ["directory.changed", acme],
    ["directory.changed", acme],
    ["membership.changed", { workspaceId: one, tenantId: "acme", role: "editor" }],
    ["directory.changed", acme],
    ["directory.changed", acme],
    ["directory.changed", acme],
    ["membership.changed", { tenantId: "acme", role: "admin" }],
    ["membership.changed", { workspaceId: two, tenantId: "acme", role: "owner" }],
    ["membership.changed", { tenantId: "acme", role: null }],
    ["membership.changed", { workspaceId: two, tenantId: "acme", role: null }],
  ]);
  assert.deepEqual(await directoryEvents(server, "cy"), []);
});

test("root links and grants send membership.changed; the user stream needs notifications or directoryEvents", async (t) => {
  const file = await usersFile(t, ["ana", "ben"], {}, { acme: { members: { ana: "admin" } } });
  const server = await start(t, { API_USERS_FILE: file, API_FEATURES: "directoryEvents" });
  const caps = (await server.call("GET", "/capabilities")).json.features;
  assert.deepEqual([caps.directoryEvents, caps.notifications], [true, false]);
  const ticket = await server.call("POST", "/me/stream-ticket", { user: "ana" });
  assert.equal(ticket.status, 201);
  const live = sse(`${server.url}/me/stream?ticket=${ticket.json.ticket}`, 1, 3000);
  await new Promise((r) => setTimeout(r, 150));
  const ws = uuid();
  assert.equal((await server.call("POST", "/workspaces", { user: "ana", body: { id: ws, title: "Live" } })).status, 201);
  assert.deepEqual((await live).events.map((e) => [e.event, e.data.data]), [["directory.changed", { tenantId: "acme" }]]);
  assert.equal((await server.call("GET", "/me/notifications", { user: "ana" })).status, 501);

  const link = (await server.call("POST", `/workspaces/${ws}/cards/root/links`, { user: "ana", body: { role: "viewer" } })).json;
  assert.equal((await server.call("POST", `/links/${encodeURIComponent(link.token)}`, { user: "ben" })).status, 200);
  const editor = { principal: { kind: "user", id: "ben" }, role: "editor" };
  const granted = await server.call("POST", `/workspaces/${ws}/cards/root/grants`, { user: "ana", body: editor });
  assert.equal(granted.status, 201);
  assert.equal((await server.call("DELETE", `/workspaces/${ws}/cards/root/grants/${granted.json.id}`, { user: "ana" })).status, 204);
  assert.equal((await server.call("DELETE", `/workspaces/${ws}/cards/root/links/${link.id}`, { user: "ana" })).status, 204);
  const mine = (role) => ["membership.changed", { workspaceId: ws, tenantId: "acme", role }];
  assert.deepEqual(await directoryEvents(server, "ben"), [mine("viewer"), mine("editor"), mine("viewer"), mine(null)]);

  const neither = await start(t, { API_USERS_FILE: file, API_FEATURES: "import" });
  assert.equal((await neither.call("POST", "/me/stream-ticket", { user: "ana" })).status, 501);
  assert.equal((await neither.call("GET", "/me/stream", { user: "ana" })).status, 501);
});

test("a deleted workspace answers 410 workspace-gone, ends its streams and keeps its id across restarts", async (t) => {
  const db = join(await tempDir(t), "db.sqlite");
  const first = await start(t, {}, db);
  const ws = uuid();
  assert.equal((await first.call("POST", "/workspaces", { body: { id: ws, title: "Doomed" } })).status, 201);
  const started = Date.now();
  const live = sse(`${first.url}/workspaces/${ws}/sync/stream`, 100, 5000);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await first.call("DELETE", `/workspaces/${ws}`)).status, 204);
  const ended = await live;
  assert.ok(Date.now() - started < 4000, "the stream ends with the workspace");
  assert.ok(ended.events.some((e) => e.event === "card.deleted" && e.data.subject === "root"));

  const paths = [
    ["GET", `/workspaces/${ws}`],
    ["GET", `/workspaces/${ws}/document`],
    ["GET", `/workspaces/${ws}/cards/root`],
    ["GET", `/workspaces/${ws}/sync/pull`],
    ["GET", `/workspaces/${ws}/sync/stream`],
    ["DELETE", `/workspaces/${ws}`],
  ];
  for (const [method, path] of paths) {
    const res = await first.call(method, path);
    assert.deepEqual([res.status, res.json?.type], [410, "urn:chlorofil:problem:workspace-gone"], `${method} ${path}`);
  }
  const tree = { id: "root", type: "container", title: "Back", autoTitle: false, data: {}, children: [] };
  const put = await first.call("PUT", `/workspaces/${ws}/document`, { headers: { "If-None-Match": "*" }, body: { tree } });
  assert.equal(put.status, 410);
  const again = await first.call("POST", "/workspaces", { body: { id: ws, title: "Doomed" } });
  assert.deepEqual([again.status, again.json.type], [409, "urn:chlorofil:problem:id-conflict"]);
  assert.deepEqual((await first.call("GET", "/workspaces")).json.items, []);
  await first.stop();

  const second = await start(t, {}, db);
  assert.equal((await second.call("GET", `/workspaces/${ws}/document`)).status, 410);
  assert.equal((await second.call("POST", "/workspaces", { body: { id: ws, title: "Doomed" } })).status, 409);
});
