/**
 * The HTTP server: SQLite-backed engine state (src/store.js), bearer identities (src/auth.js),
 * notification transport (src/delivery.js) and the contract routes (src/engine.js).
 *
 * The engine keeps one process-wide state, so `createApi` is called once per process.
 */
import { createServer } from "node:http";
import { createAuth, loadUsers } from "./auth.js";
import { installTransport } from "./delivery.js";
import { handle, provisionTenants, setDirectory, setOriginPolicy } from "./engine.js";
import { openStore } from "./store.js";

/**
 * The request line and headers may hold 64 KiB: a query parameter at its contract `maxLength` of
 * 4-byte characters, percent-encoded, passes Node's 16 KiB default.
 */
const MAX_HEADER_BYTES = 64 * 1024;

/**
 * Opens `filename`, loads it and returns an unstarted HTTP server. `usersFile` (API_USERS_FILE)
 * turns on bearer auth and may name tenants; `allowedOrigins` (API_ALLOWED_ORIGINS) are the
 * browser origins granted credentialed CORS. The users file is read first, so a broken one stops
 * the start before the database is touched; its tenants are applied (and workspaces saved before
 * tenants moved into the default tenant) and saved before the server answers.
 */
export function createApi({
  filename,
  usersFile = process.env.API_USERS_FILE,
  allowedOrigins = (process.env.API_ALLOWED_ORIGINS ?? "").split(","),
} = {}) {
  const users = usersFile ? loadUsers(usersFile) : null;
  const store = openStore(filename);
  const auth = users ? createAuth(users) : null;
  if (auth) setDirectory(auth.directory);
  provisionTenants(users ? { users: [...users.users.keys()], tenants: users.tenants } : {});
  store.flush();
  const origins = new Set(allowedOrigins.map((o) => o.trim()).filter(Boolean));
  setOriginPolicy((origin) => origins.has(origin));
  installTransport();

  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    req.apiUser = auth?.userOf(req) ?? null;
    handle(req, res).catch((error) => {
      console.error(error);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/problem+json" });
        res.end(JSON.stringify({ type: "urn:chlorofil:problem:server-error", title: "Server error", status: 500 }));
      } else res.destroy();
    });
  });
  const prune = setInterval(() => store.prune(), 3_600_000);
  prune.unref();
  server.once("close", () => {
    clearInterval(prune);
    store.flush();
    store.close();
  });
  server.store = store;
  return server;
}
