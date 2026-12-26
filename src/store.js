/**
 * Write-through persistence on `node:sqlite`: the engine (src/engine.js) keeps every workspace in
 * memory and marks what each write changed (`dirty`); `flush` writes that to SQLite in one
 * transaction before the engine answers. `load` reads everything back at boot.
 *
 * One server process owns the database file. `DatabaseSync` runs each flush to completion on the
 * event loop, so flushes never interleave.
 */
import { DatabaseSync } from "node:sqlite";
import {
  blobByKey,
  blobSaved,
  cardRow,
  dirty,
  feedFrom,
  forgetMutations,
  jobById,
  mutationById,
  notificationState,
  pruneTickets,
  restoreBlob,
  restoreFeed,
  restoreGone,
  restoreJob,
  restoreMutation,
  restoreNotificationState,
  restoreServerState,
  restoreTenant,
  restoreTicket,
  restoreWorkspace,
  serverState,
  setBlobReader,
  setFlush,
  tenantById,
  ticketByKey,
  workspaceById,
  workspaceMeta,
} from "./engine.js";

/** How long a push mutation id is remembered for replay (`limits.mutationIdRetentionSeconds`). */
export const MUTATION_RETENTION_SECONDS = 86400;
/** How long a finished import job stays readable with `GET /jobs/{id}`. */
export const JOB_RETENTION_SECONDS = 7 * 86400;
/** Versions kept per workspace (the engine's `MAX_VERSIONS`). */
const MAX_VERSIONS = 10000;

export const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS server_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  meta TEXT NOT NULL,
  saved_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS cards (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  parent_id TEXT,
  record TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS cards_by_seq ON cards (workspace_id, seq);
CREATE TABLE IF NOT EXISTS card_versions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS card_versions_by_workspace ON card_versions (workspace_id, n);
CREATE TABLE IF NOT EXISTS activity (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  entry TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS activity_by_workspace ON activity (workspace_id, n);
CREATE TABLE IF NOT EXISTS blobs (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS user_inboxes (
  user_id TEXT PRIMARY KEY,
  inbox TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS notification_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS stream_tickets (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  until INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS user_events (
  user_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  frame TEXT NOT NULL,
  PRIMARY KEY (user_id, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS user_feeds (
  user_id TEXT PRIMARY KEY,
  from_seq INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS push_mutations (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  rev TEXT NOT NULL,
  created_at TEXT NOT NULL,
  file TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS tenant_members (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
  added_at TEXT NOT NULL,
  email TEXT,
  PRIMARY KEY (tenant_id, user_id)
) STRICT;
CREATE TABLE IF NOT EXISTS deleted_workspaces (
  id TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
) STRICT;
`;

/**
 * Opens `filename` (`:memory:` for a disposable session), creates the tables, loads the whole state
 * into the engine and installs its flush. Returns the database and what was loaded.
 */
export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(SCHEMA);
  /** Versions and activity entries already in the database (objects the engine holds). */
  const saved = new WeakSet();
  const savedInboxes = new Map();
  let savedNotificationRest = "";

  const server = db.prepare("SELECT state FROM server_state").get();
  if (server) restoreServerState(JSON.parse(server.state));

  const membersOf = db.prepare("SELECT user_id, role, added_at, email FROM tenant_members WHERE tenant_id = ?");
  for (const t of db.prepare("SELECT id, seq, name, rev, created_at, file FROM tenants ORDER BY seq").all()) {
    const members = membersOf.all(t.id).map((m) => ({
      userId: m.user_id,
      role: m.role,
      addedAt: m.added_at,
      email: m.email ?? undefined,
    }));
    const row = { id: t.id, seq: Number(t.seq), name: t.name, rev: t.rev, createdAt: t.created_at };
    restoreTenant({ ...row, file: t.file === null ? undefined : JSON.parse(t.file) }, members);
  }

  for (const { id } of db.prepare("SELECT id FROM deleted_workspaces").all()) restoreGone(id);

  const cardsOf = db.prepare("SELECT record, seq, parent_id FROM cards WHERE workspace_id = ?");
  const versionsOf = db.prepare("SELECT version FROM card_versions WHERE workspace_id = ? ORDER BY n");
  const activityOf = db.prepare("SELECT entry FROM activity WHERE workspace_id = ? ORDER BY n");
  const wsRows = db.prepare("SELECT id, meta FROM workspaces").all();
  let cardCount = 0;
  for (const { id, meta } of wsRows) {
    const cards = cardsOf.all(id).map((c) => ({
      record: JSON.parse(c.record),
      seq: Number(c.seq),
      parentId: c.parent_id,
    }));
    const versions = versionsOf.all(id).map((v) => JSON.parse(v.version));
    const activity = activityOf.all(id).map((a) => JSON.parse(a.entry));
    for (const v of versions) saved.add(v);
    for (const a of activity) saved.add(a);
    restoreWorkspace(id, JSON.parse(meta), cards, versions, activity);
    cardCount += cards.length;
  }

  pruneMutations();
  for (const m of db.prepare("SELECT id, value FROM push_mutations").all()) {
    restoreMutation(m.id, JSON.parse(m.value));
  }

  const inboxRows = db.prepare("SELECT user_id, inbox FROM user_inboxes").all();
  const rest = db.prepare("SELECT state FROM notification_state").get();
  restoreNotificationState(
    inboxRows.map((r) => [r.user_id, JSON.parse(r.inbox)]),
    rest ? JSON.parse(rest.state) : undefined,
  );
  for (const r of inboxRows) savedInboxes.set(r.user_id, r.inbox);
  savedNotificationRest = rest?.state ?? "";

  db.prepare("DELETE FROM jobs WHERE updated_at < ?").run(Date.now() - JOB_RETENTION_SECONDS * 1000);
  for (const j of db.prepare("SELECT value FROM jobs").all()) restoreJob(JSON.parse(j.value));
  db.prepare("DELETE FROM stream_tickets WHERE until < ?").run(Date.now());
  for (const t of db.prepare("SELECT key, value FROM stream_tickets").all()) {
    restoreTicket(t.key, JSON.parse(t.value));
  }
  const froms = new Map(db.prepare("SELECT user_id, from_seq FROM user_feeds").all().map((f) => [f.user_id, Number(f.from_seq)]));
  const feeds = new Map();
  for (const e of db.prepare("SELECT user_id, seq, frame FROM user_events ORDER BY user_id, seq").all()) {
    let list = feeds.get(e.user_id);
    if (!list) feeds.set(e.user_id, (list = []));
    list.push({ seq: Number(e.seq), frame: e.frame });
  }
  for (const user of new Set([...froms.keys(), ...feeds.keys()])) {
    restoreFeed(user, froms.get(user) ?? 0, feeds.get(user) ?? []);
  }

  const blobBytes = db.prepare("SELECT bytes FROM blobs WHERE workspace_id = ? AND id = ?");
  setBlobReader((key) => {
    const [wsId, id] = key.split("/");
    const row = blobBytes.get(wsId, id);
    return row ? Buffer.from(row.bytes) : undefined;
  });
  for (const b of db.prepare("SELECT workspace_id, id, mime, size FROM blobs").all()) {
    restoreBlob(`${b.workspace_id}/${b.id}`, b.mime, Number(b.size));
  }

  const q = {
    deleteWorkspace: db.prepare("DELETE FROM workspaces WHERE id = ?"),
    insertGone: db.prepare("INSERT INTO deleted_workspaces (id, deleted_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING"),
    upsertWorkspace: db.prepare(
      `INSERT INTO workspaces (id, meta, saved_at) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET meta = excluded.meta, saved_at = excluded.saved_at`,
    ),
    upsertCard: db.prepare(
      `INSERT INTO cards (workspace_id, id, seq, parent_id, record) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, id) DO UPDATE
         SET seq = excluded.seq, parent_id = excluded.parent_id, record = excluded.record`,
    ),
    insertVersion: db.prepare("INSERT INTO card_versions (workspace_id, version) VALUES (?, ?)"),
    pruneVersions: db.prepare(
      `DELETE FROM card_versions WHERE workspace_id = ?1 AND n < (
         SELECT min(n) FROM (SELECT n FROM card_versions WHERE workspace_id = ?1 ORDER BY n DESC LIMIT ?2))`,
    ),
    insertActivity: db.prepare("INSERT INTO activity (workspace_id, entry) VALUES (?, ?)"),
    insertBlob: db.prepare(
      `INSERT INTO blobs (workspace_id, id, mime, size, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    ),
    deleteBlob: db.prepare("DELETE FROM blobs WHERE workspace_id = ? AND id = ?"),
    insertMutation: db.prepare(
      "INSERT INTO push_mutations (id, value, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
    ),
    upsertInbox: db.prepare(
      `INSERT INTO user_inboxes (user_id, inbox) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET inbox = excluded.inbox`,
    ),
    upsertNotifications: db.prepare(
      `INSERT INTO notification_state (id, state) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state`,
    ),
    upsertJob: db.prepare(
      `INSERT INTO jobs (id, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ),
    upsertTicket: db.prepare(
      `INSERT INTO stream_tickets (key, value, until) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, until = excluded.until`,
    ),
    deleteTicket: db.prepare("DELETE FROM stream_tickets WHERE key = ?"),
    insertUserEvent: db.prepare("INSERT OR REPLACE INTO user_events (user_id, seq, frame) VALUES (?, ?, ?)"),
    upsertFeed: db.prepare(
      `INSERT INTO user_feeds (user_id, from_seq) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET from_seq = excluded.from_seq`,
    ),
    trimUserEvents: db.prepare("DELETE FROM user_events WHERE user_id = ? AND seq <= ?"),
    upsertServer: db.prepare(
      `INSERT INTO server_state (id, state) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state`,
    ),
    upsertTenant: db.prepare(
      `INSERT INTO tenants (id, seq, name, rev, created_at, file) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, rev = excluded.rev, file = excluded.file`,
    ),
    upsertMember: db.prepare(
      `INSERT INTO tenant_members (tenant_id, user_id, role, added_at, email) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = excluded.role, email = excluded.email`,
    ),
    deleteMember: db.prepare("DELETE FROM tenant_members WHERE tenant_id = ? AND user_id = ?"),
  };

  /** The entries of `list` not yet saved, oldest first; marks them saved. */
  function unsaved(list) {
    const out = [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (saved.has(list[i])) break;
      out.push(list[i]);
    }
    out.reverse();
    for (const item of out) saved.add(item);
    return out;
  }

  /** Writes everything `dirty` names in one transaction, then clears it. */
  function flush() {
    if (
      dirty.cards.size === 0 &&
      dirty.workspaces.size === 0 &&
      dirty.deleted.size === 0 &&
      dirty.tenants.size === 0 &&
      dirty.members.size === 0 &&
      dirty.mutations.size === 0 &&
      dirty.blobs.size === 0 &&
      dirty.jobs.size === 0 &&
      dirty.tickets.size === 0 &&
      dirty.userEvents.length === 0 &&
      dirty.feeds.size === 0 &&
      !dirty.notifications
    ) {
      return;
    }
    const at = new Date().toISOString();
    const blobPuts = [...dirty.blobs].filter(([, op]) => op === "put").map(([key]) => key);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of dirty.tenants) {
        const t = tenantById(id);
        if (t) q.upsertTenant.run(id, t.seq, t.name, t.rev, t.createdAt, t.file ? JSON.stringify(t.file) : null);
      }
      for (const [tenantId, ids] of dirty.members) {
        const t = tenantById(tenantId);
        for (const userId of ids) {
          const m = t?.members.get(userId);
          if (m) q.upsertMember.run(tenantId, userId, m.role, m.addedAt, m.email ?? null);
          else q.deleteMember.run(tenantId, userId);
        }
      }
      for (const id of dirty.deleted) {
        q.deleteWorkspace.run(id);
        q.insertGone.run(id, at);
      }
      for (const id of dirty.workspaces) {
        const ws = workspaceById(id);
        if (ws) q.upsertWorkspace.run(id, JSON.stringify(workspaceMeta(ws)), at);
      }
      for (const [wsId, ids] of dirty.cards) {
        const ws = workspaceById(wsId);
        if (!ws) continue;
        if (!dirty.workspaces.has(wsId)) q.upsertWorkspace.run(wsId, JSON.stringify(workspaceMeta(ws)), at);
        for (const id of ids) {
          const row = cardRow(ws, id);
          if (row.record) q.upsertCard.run(wsId, id, row.seq, row.parentId, JSON.stringify(row.record));
        }
      }
      for (const id of new Set([...dirty.workspaces, ...dirty.cards.keys()])) {
        const ws = workspaceById(id);
        if (!ws) continue;
        for (const v of unsaved(ws.versions)) q.insertVersion.run(id, JSON.stringify(v));
        if (ws.versions.length >= MAX_VERSIONS) q.pruneVersions.run(id, MAX_VERSIONS);
        for (const a of unsaved(ws.activity)) q.insertActivity.run(id, JSON.stringify(a));
      }
      for (const [key, op] of dirty.blobs) {
        const [wsId, id] = key.split("/");
        if (op === "delete") {
          q.deleteBlob.run(wsId, id);
          continue;
        }
        const blob = blobByKey(key);
        if (blob?.bytes && workspaceById(wsId)) {
          q.insertBlob.run(wsId, id, blob.mime, blob.size, blob.bytes, at);
        }
      }
      for (const id of dirty.mutations) {
        const value = mutationById(id);
        if (value !== undefined) q.insertMutation.run(id, JSON.stringify(value), Date.now());
      }
      for (const id of dirty.jobs) {
        const job = jobById(id);
        if (job) q.upsertJob.run(id, JSON.stringify(job), Date.now());
      }
      for (const [key, op] of dirty.tickets) {
        const value = ticketByKey(key);
        if (op === "put" && value) q.upsertTicket.run(key, JSON.stringify(value), value.until);
        else q.deleteTicket.run(key);
      }
      for (const e of dirty.userEvents) q.insertUserEvent.run(e.user, e.seq, e.frame);
      for (const user of dirty.feeds) {
        const from = feedFrom(user);
        q.upsertFeed.run(user, from);
        q.trimUserEvents.run(user, from);
      }
      const inboxWrites = [];
      let restWrite;
      if (dirty.notifications) {
        const state = notificationState();
        for (const [user, list] of Object.entries(state.inboxes)) {
          const json = JSON.stringify(list);
          if (savedInboxes.get(user) !== json) {
            q.upsertInbox.run(user, json);
            inboxWrites.push([user, json]);
          }
        }
        const json = JSON.stringify(state.rest);
        if (json !== savedNotificationRest) {
          q.upsertNotifications.run(json);
          restWrite = json;
        }
      }
      q.upsertServer.run(JSON.stringify(serverState()));
      db.exec("COMMIT");
      for (const [user, json] of inboxWrites) savedInboxes.set(user, json);
      if (restWrite !== undefined) savedNotificationRest = restWrite;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    for (const key of blobPuts) blobSaved(key);
    dirty.tenants.clear();
    dirty.members.clear();
    dirty.deleted.clear();
    dirty.workspaces.clear();
    dirty.cards.clear();
    dirty.mutations.clear();
    dirty.blobs.clear();
    dirty.jobs.clear();
    dirty.tickets.clear();
    dirty.userEvents.length = 0;
    dirty.feeds.clear();
    dirty.notifications = false;
  }

  /** Drops push mutations past the replay window and expired stream tickets. */
  function prune() {
    pruneTickets();
    flush();
    pruneMutations();
  }

  /** Drops push mutations past the replay window, in the database and the engine. */
  function pruneMutations() {
    const cutoff = Date.now() - MUTATION_RETENTION_SECONDS * 1000;
    const gone = db.prepare("DELETE FROM push_mutations WHERE created_at < ? RETURNING id").all(cutoff);
    forgetMutations(gone.map((r) => r.id));
  }

  setFlush(async () => flush());
  return {
    db,
    flush,
    pruneMutations,
    prune,
    close: () => db.close(),
    loaded: { workspaces: wsRows.length, cards: cardCount },
  };
}
