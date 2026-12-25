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
  forgetMutations,
  mutationById,
  notificationState,
  restoreBlob,
  restoreMutation,
  restoreNotificationState,
  restoreServerState,
  restoreWorkspace,
  serverState,
  setBlobReader,
  setFlush,
  workspaceById,
  workspaceMeta,
} from "./engine.js";

/** How long a push mutation id is remembered for replay (`limits.mutationIdRetentionSeconds`). */
export const MUTATION_RETENTION_SECONDS = 86400;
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
CREATE TABLE IF NOT EXISTS push_mutations (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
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
    upsertServer: db.prepare(
      `INSERT INTO server_state (id, state) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state`,
    ),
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
      dirty.mutations.size === 0 &&
      dirty.blobs.size === 0 &&
      !dirty.notifications
    ) {
      return;
    }
    const at = new Date().toISOString();
    const blobPuts = [...dirty.blobs].filter(([, op]) => op === "put").map(([key]) => key);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of dirty.deleted) q.deleteWorkspace.run(id);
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
    dirty.deleted.clear();
    dirty.workspaces.clear();
    dirty.cards.clear();
    dirty.mutations.clear();
    dirty.blobs.clear();
    dirty.notifications = false;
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
    close: () => db.close(),
    loaded: { workspaces: wsRows.length, cards: cardCount },
  };
}
