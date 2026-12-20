import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { invalid, limits, Problem, readDocument, uuid } from "./document.js";

function send(res, status, value) {
  res.writeHead(status, {
    "Content-Type": status >= 400 ? "application/problem+json" : "application/json",
    "Cache-Control": "no-store",
  });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
}

export function createApi(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY, rev TEXT NOT NULL, document TEXT NOT NULL
    ) STRICT;
  `);
  const get = db.prepare("SELECT rev, document FROM workspaces WHERE id = ?");
  const revision = db.prepare("SELECT rev FROM workspaces WHERE id = ?");
  const insert = db.prepare("INSERT INTO workspaces VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING");
  const update = db.prepare("UPDATE workspaces SET rev = ?, document = ? WHERE id = ? AND rev = ?");

  async function handle(req, res) {
    const path = req.url.split("?")[0];
    if (path === "/capabilities" && req.method === "GET") {
      return send(res, 200, {
        levels: ["L0"],
        auth: [{ type: "none" }],
        conflictPolicy: "client",
        limits,
        features: {},
      });
    }
    const match = /^\/workspaces\/([^/]+)\/document$/.exec(path);
    if (!match || !["GET", "PUT"].includes(req.method)) {
      throw new Problem(501, "not-implemented", "Only L0 document storage is available");
    }
    const id = match[1].toLowerCase();
    if (!uuid.test(id)) invalid("Expected workspace UUID");
    const none = req.headers["if-none-match"];
    if (req.method === "GET") {
      const row = get.get(id);
      if (!row) throw new Problem(404, "not-found", "Workspace not found");
      const tag = '"' + row.rev + '"';
      res.setHeader("ETag", tag);
      if (none === "*" || none?.split(",").some((t) => t.trim().replace(/^W\//, "") === tag)) {
        return send(res, 304);
      }
      return send(res, 200, row.document);
    }

    const expected = req.headers["if-match"];
    if (none !== undefined && (none !== "*" || expected !== undefined)) {
      invalid("Use If-None-Match: * alone to create");
    }
    if (!expected && !none) {
      throw new Problem(428, "precondition-required", "Supply If-Match or If-None-Match");
    }
    const json = await readDocument(req);
    const rev = randomUUID();
    const previous = /^"([^"]+)"$/.exec(expected)?.[1] ?? null;
    const result = none ? insert.run(id, rev, json) : update.run(rev, json, id, previous);
    if (!result.changes) {
      throw new Problem(412, "precondition-failed", "Revision mismatch", {
        currentRev: revision.get(id)?.rev ?? null,
      });
    }
    res.setHeader("ETag", '"' + rev + '"');
    send(res, none ? 201 : 200, { rev });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      req.resume();
      if (error instanceof Problem) return send(res, error.body.status, error.body);
      console.error(error);
      send(res, 500, { status: 500, type: "about:blank", title: "Internal server error" });
    });
  });
  server.once("close", () => db.close());
  return server;
}
