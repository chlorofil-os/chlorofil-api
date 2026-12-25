/**
 * Entry point: `node src/main.js`. HOST (127.0.0.1), PORT (4014) and DB_PATH
 * (data/workspaces.sqlite, `:memory:` for a disposable session); the API_* variables are in the
 * README. Prints `Listening on <url>` when ready.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createApi } from "./server.js";

const filename = process.env.DB_PATH ?? "data/workspaces.sqlite";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4014);
if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
const server = createApi({ filename });
server.listen(port, host, () => {
  const { workspaces, cards } = server.store.loaded;
  console.log(`Listening on http://${host}:${server.address().port} workspaces=${workspaces} cards=${cards}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
