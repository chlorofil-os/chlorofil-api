/**
 * Test helpers: each test starts its own server process (`node src/main.js`, port 0) because the
 * engine keeps one process-wide state; `env` sets its API_* configuration.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = new URL("../src/main.js", import.meta.url).pathname;

/** A fresh temporary directory, removed after the test. */
export async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "chlorofil-api-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Writes a users file with `ids` (token `token-<id>-0123456789`), `groups` and, when given,
 * `tenants`, and returns its path.
 */
export async function usersFile(t, ids, groups = {}, tenants = undefined) {
  const file = join(await tempDir(t), "users.json");
  const users = ids.map((id) => ({ id, name: id.toUpperCase(), email: `${id}@example.com`, token: tokenOf(id) }));
  await writeFile(file, JSON.stringify({ users, groups, ...(tenants ? { tenants } : {}) }));
  return file;
}

export const tokenOf = (id) => `token-${id}-0123456789`;

/**
 * Starts a server on `DB_PATH` (default `:memory:`) with `env`; resolves `{ url, call, stop }`.
 * `call(method, path, { body, headers, user, raw })` sends JSON (or `raw` bytes) and resolves the
 * response with `json` (parsed body or undefined).
 */
export async function start(t, env = {}, dbPath = ":memory:") {
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DB_PATH: dbPath, API_LOG_REQUESTS: "false", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const url = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      const m = /Listening on (\S+)/.exec(out);
      if (m) resolve(m[1]);
    });
    child.once("exit", (code) => reject(new Error(`server exited ${code}: ${stderr}`)));
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    child.kill("SIGTERM");
    await exited;
  };
  t.after(stop);
  async function call(method, path, { body, headers = {}, user, raw, type } = {}) {
    const h = { ...headers };
    if (user) h.Authorization = `Bearer ${tokenOf(user)}`;
    let payload;
    if (raw !== undefined) payload = raw;
    else if (body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      h["Content-Type"] ??= type ?? "application/json";
    }
    const res = await fetch(url + path, { method, headers: h, body: payload });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return Object.assign(res, { json, text: text });
  }
  return { url, call, stop, stderr: () => stderr };
}

export const uuid = () => randomUUID();

/** A card node for a document tree. */
export const node = (id, extra = {}) => ({
  id,
  type: "note",
  title: "Card",
  autoTitle: false,
  data: {},
  children: [],
  ...extra,
});

/** Opens an SSE stream and collects events until `count` arrived or `ms` passed. */
export async function sse(url, count, ms = 3000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const events = [];
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return { status: res.status, events };
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += Buffer.from(chunk).toString("utf8");
      let i;
      while ((i = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const ev = {};
        for (const line of block.split("\n")) {
          const m = /^(id|event|data): ?(.*)$/.exec(line);
          if (m) ev[m[1]] = m[1] === "data" ? JSON.parse(m[2]) : m[2];
        }
        if (ev.event) events.push(ev);
      }
      if (events.length >= count) break;
    }
    return { status: res.status, events };
  } catch (error) {
    if (error.name === "AbortError") return { status: 200, events };
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
