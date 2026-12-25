/**
 * The HTTP server: SQLite-backed engine state (src/store.js), bearer identities (src/auth.js),
 * notification transport (src/delivery.js) and the contract routes (src/engine.js).
 *
 * The engine keeps one process-wide state, so `createApi` is called once per process.
 */
import { createServer } from "node:http";
import { createAuth, loadUsers } from "./auth.js";
import { installTransport } from "./delivery.js";
import { handle, setDirectory, setOriginPolicy } from "./engine.js";
import { openStore } from "./store.js";

/**
 * The request line and headers may hold 64 KiB: a query parameter at its contract `maxLength` of
 * 4-byte characters, percent-encoded, passes Node's 16 KiB default.
 */
const MAX_HEADER_BYTES = 64 * 1024;

/**
 * Opens `filename`, loads it and returns an unstarted HTTP server. `usersFile` (API_USERS_FILE)
 * turns on bearer auth; `allowedOrigins` (API_ALLOWED_ORIGINS) are the browser origins granted
 * credentialed CORS.
 */
export function createApi({
  filename,
  usersFile = process.env.API_USERS_FILE,
  allowedOrigins = (process.env.API_ALLOWED_ORIGINS ?? "").split(","),
} = {}) {
  const store = openStore(filename);
  const auth = usersFile ? createAuth(loadUsers(usersFile)) : null;
  if (auth) setDirectory(auth.directory);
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
  const prune = setInterval(() => store.pruneMutations(), 3_600_000);
  prune.unref();
  server.once("close", () => {
    clearInterval(prune);
    store.flush();
    store.close();
  });
  server.store = store;
  return server;
}
