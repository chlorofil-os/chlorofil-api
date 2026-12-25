/** State outside the card tree survives a restart: import jobs, stream tickets, user-stream replay. */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { sse, start, tempDir, usersFile, uuid } from "./helpers.js";

test("import jobs and stream tickets survive a restart", async (t) => {
  const file = join(await tempDir(t), "db.sqlite");
  const first = await start(t, {}, file);
  const ws = uuid();
  await first.call("POST", "/workspaces", { body: { id: ws, title: "Jobs" } });
  const file0 = (await first.call("GET", `/workspaces/${ws}/export`)).json;
  const etag = (await first.call("GET", `/workspaces/${ws}/document`)).headers.get("etag");
  const job = await first.call("POST", `/workspaces/${ws}/import`, { body: file0, headers: { "If-Match": etag } });
  assert.equal(job.status, 202, job.text);
  let state;
  for (let i = 0; i < 50 && state !== "succeeded"; i++) {
    state = (await first.call("GET", `/jobs/${job.json.id}`)).json.status;
    if (state !== "succeeded") await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(state, "succeeded");
  const ticket = (await first.call("POST", `/workspaces/${ws}/sync/stream-ticket`)).json.ticket;
  await first.stop();

  const second = await start(t, {}, file);
  const again = await second.call("GET", `/jobs/${job.json.id}`);
  assert.equal(again.status, 200);
  assert.equal(again.json.status, "succeeded");
  assert.ok(again.json.result.rev);
  const streamUrl = `${second.url}/workspaces/${ws}/sync/stream?ticket=${ticket}`;
  assert.equal((await sse(streamUrl, 0, 300)).status, 200);
  assert.equal((await sse(streamUrl, 0, 300)).status, 401);
});

test("the user stream replays events from before a restart after Last-Event-ID", async (t) => {
  const file = join(await tempDir(t), "db.sqlite");
  const users = await usersFile(t, ["ana", "ben"]);
  const env = { API_USERS_FILE: users };
  const first = await start(t, env, file);
  const ws = uuid();
  await first.call("POST", "/workspaces", { body: { id: ws, title: "Feed" }, user: "ana" });
  await first.call("POST", `/workspaces/${ws}/cards/root/grants`, {
    user: "ana",
    body: { principal: { kind: "user", id: "ben" }, role: "viewer" },
  });
  const notify = (call, text) =>
    call("POST", `/workspaces/${ws}/notifications`, {
      user: "ana",
      body: { recipients: { principals: ["ben"] }, kind: "app.ping", level: "info", text },
    });
  const ticket = (await first.call("POST", "/me/stream-ticket", { user: "ben" })).json.ticket;
  const live = sse(`${first.url}/me/stream?ticket=${ticket}`, 1, 3000);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await notify(first.call, "one")).status, 201);
  const seen = await live;
  assert.equal(seen.events[0].event, "notification.created");
  await notify(first.call, "two");
  await first.stop();

  const second = await start(t, env, file);
  const ticket2 = (await second.call("POST", "/me/stream-ticket", { user: "ben" })).json.ticket;
  const resumed = await sse(`${second.url}/me/stream?ticket=${ticket2}&lastEventId=${encodeURIComponent(seen.events[0].id)}`, 1, 2000);
  assert.deepEqual(
    resumed.events.map((e) => [e.event, e.data.data.text ?? e.data.data.notification?.text]),
    [["notification.created", "two"]],
  );
});
