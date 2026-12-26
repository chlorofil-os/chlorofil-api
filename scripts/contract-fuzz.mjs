#!/usr/bin/env node
/**
 * Contract fuzzing (`npm run contract:fuzz`): Schemathesis against this server at every level and
 * feature it serves, with the vendored contract (contract/openapi.yaml, contract/schemathesis.toml,
 * copied from the framework). Mirrors the framework's `scripts/contract-fuzz.mjs`, which runs the
 * same check against the contract fake. Not part of `npm run check`.
 *
 * Starts `src/main.js` on FUZZ_PORT (default 4015) with an in-memory database and a users file
 * holding the user `fuzz` (bearer auth, so L4, activity and notifications are served) as the only
 * admin of the tenant `acme` that schemathesis.toml points `tenantId` at (the framework runs its
 * fake with `--tenants acme=fuzz:admin`, decision 312), unless FUZZ_URL names a running server.
 * Seeds the workspace that schemathesis.toml points `ws` at (in `acme`, the fuzz user's tenant),
 * skips the SSE streams (they never end) and the assistant (not configured). Runs `uvx
 * schemathesis==<VERSION>` by default; FUZZ_RUNNER=docker uses the pinned image instead. Extra
 * arguments go to `schemathesis run`. Exit code: Schemathesis's.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const VERSION = "4.31.0";
const IMAGE = `schemathesis/schemathesis:${VERSION}@sha256:58a4ffa68cd690a04eb70fd2d1c790acd54cd73986c777ec2556c901b6b707e4`;
const WS = "5c0ffee0-0000-4000-8000-00000000f022";
const TOKEN = "fuzz-token-0123456789abcdef";
const SKIPPED = ["syncStream", "userStream", "createAssistantTurn"];

const root = resolve(import.meta.dirname, "..");
const contract = resolve(root, "contract");
const port = process.env.FUZZ_PORT ?? "4015";
const url = process.env.FUZZ_URL ?? `http://127.0.0.1:${port}`;
const docker = process.env.FUZZ_RUNNER === "docker";
const contractPath = docker ? "/contract" : contract;
const dir = mkdtempSync(join(tmpdir(), "chlorofil-api-fuzz-"));

/** The server as a child process; resolves once it listens. */
function startServer() {
  const users = join(dir, "users.json");
  writeFileSync(
    users,
    JSON.stringify({
      users: [{ id: "fuzz", name: "Fuzz", email: "fuzz@example.com", token: TOKEN }],
      tenants: { acme: { name: "Acme", members: { fuzz: "admin" } } },
    }),
  );
  const child = spawn(process.execPath, [resolve(root, "src", "main.js")], {
    env: {
      ...process.env,
      PORT: port,
      HOST: "127.0.0.1",
      DB_PATH: ":memory:",
      API_USERS_FILE: users,
      API_LOG_REQUESTS: process.env.API_LOG_REQUESTS ?? "false",
    },
  });
  child.stderr.pipe(process.stderr);
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("the server did not start")), 10000);
    child.stdout.on("data", (chunk) => {
      if (!String(chunk).includes("Listening")) return;
      clearTimeout(timer);
      done(child);
    });
  });
}

/** Creates the fuzzed workspace: a root and one note, owned by `fuzz`. */
async function seed() {
  const tree = {
    id: "root",
    title: "Fuzz",
    type: "container",
    autoTitle: false,
    data: {},
    capabilities: { canDelete: false, canMove: false, canResize: false },
    children: [
      {
        id: "7c0e2d0b-1f5e-4a8e-b0c7-2f1d9e6a4b33",
        title: "Note",
        type: "note",
        autoTitle: false,
        data: { text: "hello" },
        capabilities: {},
        children: [],
      },
    ],
  };
  const res = await fetch(`${url}/workspaces/${WS}/document`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-None-Match": "*", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ tree }),
  });
  if (res.status !== 201 && res.status !== 412) throw new Error(`seeding: HTTP ${res.status}`);
}

const server = process.env.FUZZ_URL ? null : await startServer();
let status = 1;
try {
  await seed();
  const schemathesis = [
    "--config-file",
    `${contractPath}/schemathesis.toml`,
    "--no-color",
    "run",
    `${contractPath}/openapi.yaml`,
    "--url",
    url,
    "--header",
    `Authorization: Bearer ${TOKEN}`,
    ...SKIPPED.flatMap((id) => ["--exclude-operation-id", id]),
    ...process.argv.slice(2),
  ];
  if (docker) {
    const args = ["run", "--rm", "--network", "host", "-v", `${contract}:/contract:ro`, IMAGE];
    status = spawnSync("docker", [...args, ...schemathesis], { stdio: "inherit" }).status ?? 1;
  } else {
    status = spawnSync("uvx", [`schemathesis==${VERSION}`, ...schemathesis], { stdio: "inherit" }).status ?? 1;
  }
} finally {
  server?.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
