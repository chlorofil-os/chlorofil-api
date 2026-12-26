/** Bearer auth from a users file: L4 sharing, `GET /me`, activity, notifications and watches. */
import assert from "node:assert/strict";
import test from "node:test";
import { sse, start, tokenOf, usersFile, uuid } from "./helpers.js";

const merge = "application/merge-patch+json";

async function server(t) {
  const file = await usersFile(t, ["ana", "ben", "cy"], { crew: ["cy"] });
  return start(t, { API_USERS_FILE: file });
}

test("bearer auth: capabilities stay open, everything else needs a known token", async (t) => {
  const { call } = await server(t);
  const caps = (await call("GET", "/capabilities")).json;
  assert.deepEqual(caps.auth, [{ type: "bearer" }]);
  assert.deepEqual(caps.levels, ["L0", "L1", "L2", "L3", "L4", "L5"]);
  assert.equal(caps.features.activity, true);
  assert.equal(caps.features.notifications, true);
  assert.equal((await call("GET", "/workspaces")).status, 401);
  assert.equal((await call("GET", "/me", { headers: { Authorization: "Bearer wrong-token-000000" } })).status, 401);
  const me = await call("GET", "/me", { user: "ana" });
  assert.deepEqual(me.json, {
    id: "ana",
    name: "ANA",
    email: "ana@example.com",
    tenants: [{ id: "default", name: "Default", role: "member" }],
  });
});

test("grants, roles, links, people and last-owner protection", async (t) => {
  const { call } = await server(t);
  const ws = uuid();
  await call("POST", "/workspaces", { body: { id: ws, title: "Shared" }, user: "ana" });
  const card = (await call("POST", `/workspaces/${ws}/cards`, {
    user: "ana",
    body: { id: uuid(), parentId: "root", orderKey: "V", type: "note", title: "N", autoTitle: false, data: {} },
  })).json;
  assert.equal((await call("GET", `/workspaces/${ws}`, { user: "ben" })).status, 404);
  assert.equal((await call("GET", `/workspaces/${ws}/cards/${card.id}`, { user: "ben" })).status, 403);

  const grant = await call("POST", `/workspaces/${ws}/cards/${card.id}/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "viewer" },
  });
  assert.equal(grant.status, 201, grant.text);
  assert.equal((await call("GET", `/workspaces/${ws}/cards/${card.id}`, { user: "ben" })).status, 200);
  const perms = (await call("GET", `/workspaces/${ws}/cards/${card.id}/permissions`, { user: "ben" })).json;
  assert.equal(perms.role, "viewer");
  const patch = await call("PATCH", `/workspaces/${ws}/cards/${card.id}`, {
    user: "ben",
    type: merge,
    body: { title: "x" },
    headers: { "If-Match": JSON.stringify(card.rev) },
  });
  assert.equal(patch.status, 403);
  await call("POST", `/workspaces/${ws}/cards/root/grants`, {
    user: "ana",
    body: { principal: { kind: "group", id: "crew" }, role: "editor" },
  });
  assert.equal((await call("GET", `/workspaces/${ws}/cards/root`, { user: "cy" })).status, 200);

  const link = await call("POST", `/workspaces/${ws}/cards/${card.id}/links`, { user: "ana", body: { role: "editor" } });
  assert.equal(link.status, 201);
  const redeemed = await call("POST", `/links/${encodeURIComponent(link.json.token)}`, { user: "ben" });
  assert.deepEqual(redeemed.json, { workspaceId: ws, cardId: card.id, role: "editor" });
  const people = (await call("GET", `/workspaces/${ws}/people`, { user: "ana" })).json.items.map((p) => p.id).sort();
  assert.deepEqual(people, ["ana", "ben", "cy"]);
  await call("DELETE", `/workspaces/${ws}/cards/${card.id}/links/${link.json.id}`, { user: "ana" });
  assert.equal((await call("POST", `/links/${encodeURIComponent(link.json.token)}`, { user: "ben" })).status, 410);

  const grants = (await call("GET", `/workspaces/${ws}/cards/root/grants`, { user: "ana" })).json.items;
  const owner = grants.find((g) => g.role === "owner");
  const last = await call("DELETE", `/workspaces/${ws}/cards/root/grants/${owner.id}`, { user: "ana" });
  assert.equal(last.json.type, "urn:chlorofil:problem:last-owner");
});

test("activity, notifications to the inbox and user stream, and card watches", async (t) => {
  const { call, url } = await server(t);
  const ws = uuid();
  await call("POST", "/workspaces", { body: { id: ws, title: "Team" }, user: "ana" });
  await call("POST", `/workspaces/${ws}/cards/root/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "editor" },
  });
  const ticket = (await call("POST", "/me/stream-ticket", { user: "ben" })).json.ticket;
  const userEvents = sse(`${url}/me/stream?ticket=${ticket}`, 2, 3000);
  await new Promise((r) => setTimeout(r, 150));

  const sent = await call("POST", `/workspaces/${ws}/notifications`, {
    user: "ana",
    body: { recipients: { principals: ["ben"] }, kind: "app.ping", level: "info", text: "Hello" },
  });
  assert.equal(sent.status, 201, sent.text);
  assert.equal(sent.json.status, "delivered");
  const inbox = (await call("GET", "/me/notifications", { user: "ben" })).json.items;
  assert.ok(inbox.some((n) => n.text === "Hello" && n.readAt === null));

  const card = { id: uuid(), parentId: "root", orderKey: "V", type: "note", title: "W", autoTitle: false, data: {} };
  const created = (await call("POST", `/workspaces/${ws}/cards`, { user: "ana", body: card })).json;
  const watch = await call("POST", "/me/watches", { user: "ben", body: { workspaceId: ws, cardId: card.id, subtree: false } });
  assert.equal(watch.status, 201, watch.text);
  await call("PATCH", `/workspaces/${ws}/cards/${card.id}`, {
    user: "ana",
    type: merge,
    body: { title: "W2" },
    headers: { "If-Match": JSON.stringify(created.rev) },
  });
  const kinds = (await call("GET", "/me/notifications", { user: "ben" })).json.items.map((n) => n.kind);
  assert.ok(kinds.includes("card.changed"), kinds.join());
  const events = await userEvents;
  assert.ok(events.events.some((e) => e.event === "notification.created"), JSON.stringify(events));

  const activity = (await call("GET", `/workspaces/${ws}/activity`, { user: "ana" })).json.items;
  assert.ok(activity.length >= 2);
  assert.equal(activity[0].actor.id, "ana");

  const later = new Date(Date.now() + 3_600_000).toISOString();
  const scheduled = await call("POST", `/workspaces/${ws}/notifications`, {
    user: "ana",
    body: { recipients: { principals: ["ben"] }, kind: "app.remind", level: "info", text: "Later", deliverAt: later, key: "r1" },
  });
  assert.equal(scheduled.json.status, "scheduled");
  assert.equal((await call("DELETE", `/workspaces/${ws}/notifications/scheduled/r1`, { user: "ana" })).status, 204);
  assert.equal((await call("DELETE", `/workspaces/${ws}/notifications/scheduled/r1`, { user: "ana" })).status, 404);

  const badHook = await call("POST", "/me/notification-channels", {
    user: "ben",
    body: { kind: "webhook", title: "Hook", config: { url: "http://example.com", secret: "0123456789abcdef" } },
  });
  assert.equal(badHook.status, 400);
  const hook = await call("POST", "/me/notification-channels", {
    user: "ben",
    body: { kind: "webhook", title: "Hook", config: { url: "https://example.com/hook", secret: "0123456789abcdef" } },
  });
  assert.equal(hook.status, 201, hook.text);
  assert.equal(hook.json.config.secret, undefined);
  assert.equal((await call("POST", "/me/notification-channels/connect/slack", { user: "ben", body: { returnUrl: "https://app.example/" } })).status, 400);
  assert.equal(tokenOf("ben").length > 16, true);
});

test("notifications batch: one 400 for a malformed item, else a receipt or a problem per item in order", async (t) => {
  const { call } = await server(t);
  const ws = uuid();
  await call("POST", "/workspaces", { body: { id: ws, title: "Team" }, user: "ana" });
  await call("POST", `/workspaces/${ws}/cards/root/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "editor" },
  });
  const batch = `/workspaces/${ws}/notifications/batch`;
  const note = (extra) => ({ recipients: { principals: ["ben"] }, kind: "app.ping", level: "info", text: "Hi", ...extra });
  const pings = async () => (await call("GET", "/me/notifications", { user: "ben" })).json.items.filter((n) => n.kind === "app.ping");

  const bad = await call("POST", batch, { user: "ana", body: { items: [note(), note({ level: "loud" })] } });
  assert.deepEqual([bad.status, bad.json.errors[0].pointer], [400, "/items/1/level"]);
  assert.deepEqual(await pings(), []);
  assert.equal((await call("POST", batch, { user: "ana", body: { items: [] } })).status, 400);
  assert.equal((await call("POST", batch, { user: "ana", body: { items: [note()], more: 1 } })).status, 400);
  assert.equal((await call("POST", batch, { user: "cy", body: { items: [note()] } })).status, 403);

  const later = new Date(Date.now() + 3_600_000).toISOString();
  const res = await call("POST", batch, {
    user: "ana",
    body: {
      items: [
        note({ text: "Now" }),
        note({ deliverAt: later, key: "k1" }),
        note({ recipients: { principals: ["cy"] } }),
        note({ cardId: uuid() }),
        note({ deliverAt: later, key: "k1", text: "Again" }),
      ],
    },
  });
  assert.equal(res.status, 200, res.text);
  const [sent, scheduled, noAccess, noCard, replaced] = res.json.results;
  assert.deepEqual(sent, { receipt: { status: "delivered", recipients: 1 } });
  assert.deepEqual([scheduled.receipt.status, scheduled.receipt.key], ["scheduled", "k1"]);
  assert.deepEqual([noAccess.problem.status, noAccess.problem.errors[0].pointer], [400, "/recipients/principals/0"]);
  assert.deepEqual([noCard.problem.type, noCard.problem.status], ["urn:chlorofil:problem:not-found", 404]);
  assert.deepEqual([replaced.receipt.key, replaced.receipt.replaced], ["k1", true]);
  const pending = (await call("GET", `/workspaces/${ws}/notifications/scheduled`, { user: "ana" })).json.items;
  assert.deepEqual(pending.map((p) => p.text), ["Again"]);
  assert.deepEqual((await pings()).map((n) => n.text), ["Now"]);
});
