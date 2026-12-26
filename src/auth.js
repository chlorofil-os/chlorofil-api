/**
 * Bearer-token identities from a users file (API_USERS_FILE). Without one the server is anonymous
 * (`auth: none`) and this module resolves no user.
 *
 * The file is JSON:
 *
 *   { "users": [{ "id": "ana", "name": "Ana", "email": "ana@example.com",
 *                 "tokenSha256": "<hex SHA-256 of the token>" }],
 *     "groups": { "crew": ["ana", "ben"] },
 *     "tenants": { "acme": { "name": "Acme", "members": { "ana": "admin", "ben": "member" } } } }
 *
 * `token` (plain) is accepted instead of `tokenSha256` for development files. A user id is the
 * `user` principal id grants name; `email` lets an `email` principal reach the user; `groups`
 * expands `group` principals (spec 06-persistence-sync §5.2). `tenants` (optional) names tenants
 * by id (letters, digits, `.`, `_`, `-`, at most 128) with a `name` (default: the id capitalised)
 * and each member's role, `member` or `admin` (decision 249); the engine applies it at boot
 * (`provisionTenants`), and a user it names in no tenant joins the tenant `default` as `member`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest();
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Reads and checks a users file; throws with the first problem. `tenants` comes back as a Map of
 * id → `{ name?, members: [userId, role][] }`.
 */
export function loadUsers(file) {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || !Array.isArray(parsed.users)) throw new Error(`${file}: "users" must be an array`);
  const users = new Map();
  for (const [i, u] of parsed.users.entries()) {
    if (!u || typeof u.id !== "string" || !u.id || u.id.length > 128) {
      throw new Error(`${file}: users[${i}].id must be a non-empty string`);
    }
    if (users.has(u.id)) throw new Error(`${file}: users[${i}].id ${u.id} is repeated`);
    const hash =
      typeof u.tokenSha256 === "string" && /^[0-9a-f]{64}$/i.test(u.tokenSha256)
        ? Buffer.from(u.tokenSha256, "hex")
        : typeof u.token === "string" && u.token.length >= 16
          ? sha256(u.token)
          : null;
    if (!hash) throw new Error(`${file}: users[${i}] needs tokenSha256 (hex) or a token of 16+ characters`);
    users.set(u.id, {
      id: u.id,
      name: typeof u.name === "string" && u.name ? u.name : u.id,
      email: typeof u.email === "string" && u.email ? u.email : undefined,
      hash,
    });
  }
  const groups = new Map(
    Object.entries(parsed.groups ?? {}).map(([id, members]) => [
      id,
      Array.isArray(members) ? members.filter((m) => users.has(m)) : [],
    ]),
  );
  const tenants = new Map();
  const listed = parsed.tenants ?? {};
  if (!listed || typeof listed !== "object" || Array.isArray(listed)) {
    throw new Error(`${file}: "tenants" must be an object`);
  }
  for (const [id, t] of Object.entries(listed)) {
    if (!TENANT_ID.test(id)) throw new Error(`${file}: tenant id ${JSON.stringify(id)} is not letters, digits, . _ - (at most 128)`);
    if (!t || typeof t !== "object" || Array.isArray(t)) throw new Error(`${file}: tenants.${id} must be an object`);
    if (t.name !== undefined && (typeof t.name !== "string" || !t.name || [...t.name].length > 200)) {
      throw new Error(`${file}: tenants.${id}.name must be a string of 1 to 200 characters`);
    }
    const members = t.members ?? {};
    if (!members || typeof members !== "object" || Array.isArray(members)) {
      throw new Error(`${file}: tenants.${id}.members must be an object of user id → role`);
    }
    for (const [user, role] of Object.entries(members)) {
      if (!users.has(user)) throw new Error(`${file}: tenants.${id}.members names ${user}, who is not in "users"`);
      if (role !== "member" && role !== "admin") throw new Error(`${file}: tenants.${id}.members.${user} must be member or admin`);
    }
    tenants.set(id, { ...(t.name === undefined ? {} : { name: t.name }), members: Object.entries(members) });
  }
  return { users, groups, tenants };
}

/** Resolves requests to users and serves the engine's directory hooks. */
export function createAuth({ users, groups }) {
  const byEmail = new Map(
    [...users.values()].filter((u) => u.email).map((u) => [u.email.toLowerCase(), u.id]),
  );
  return {
    /** The user of `Authorization: Bearer <token>`, else null. */
    userOf(req) {
      const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
      if (!match) return null;
      const hash = sha256(match[1]);
      for (const u of users.values()) if (timingSafeEqual(u.hash, hash)) return u.id;
      return null;
    },
    directory: {
      nameOf: (id) => users.get(id)?.name ?? id,
      emailOf: (id) => users.get(id)?.email,
      userIdByEmail: (email) => byEmail.get(String(email).toLowerCase()),
      groupMembers: (id) => groups.get(id) ?? [],
    },
  };
}
