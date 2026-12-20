import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createApi } from "./server.js";

const filename = process.env.DB_PATH ?? "data/workspaces.sqlite";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4014);
mkdirSync(dirname(filename), { recursive: true });
const server = createApi(filename);
server.listen(port, host, () =>
  console.log(`Listening on http://${host}:${server.address().port}`),
);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
