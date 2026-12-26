/** Unit tests: users file and bearer resolution, Web Push encryption and VAPID, private addresses. */
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createAuth, loadUsers } from "../src/auth.js";
import { encryptPushPayload, isPrivateAddress, vapidAuthorization } from "../src/delivery.js";
import { tempDir } from "./helpers.js";

test("users file: hashed and plain tokens resolve; bad files are refused", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "users.json");
  const hashed = createHash("sha256").update("secret-token-for-ben").digest("hex");
  await writeFile(
    file,
    JSON.stringify({
      users: [
        { id: "ana", token: "plain-token-for-ana", email: "Ana@Example.com" },
        { id: "ben", name: "Ben", tokenSha256: hashed },
      ],
      groups: { crew: ["ana", "ghost"] },
    }),
  );
  const auth = createAuth(loadUsers(file));
  const req = (value) => ({ headers: { authorization: value } });
  assert.equal(auth.userOf(req("Bearer plain-token-for-ana")), "ana");
  assert.equal(auth.userOf(req("bearer secret-token-for-ben")), "ben");
  assert.equal(auth.userOf(req("Bearer nope")), null);
  assert.equal(auth.userOf({ headers: {} }), null);
  assert.equal(auth.directory.nameOf("ana"), "ana");
  assert.equal(auth.directory.nameOf("ben"), "Ben");
  assert.equal(auth.directory.userIdByEmail("ana@example.COM"), "ana");
  assert.deepEqual(auth.directory.groupMembers("crew"), ["ana"]);

  const bad = join(dir, "bad.json");
  await writeFile(bad, JSON.stringify({ users: [{ id: "x", token: "short" }] }));
  assert.throws(() => loadUsers(bad), /token of 16\+/);
  await writeFile(bad, JSON.stringify({ users: [{ id: "x", token: "a".repeat(16) }, { id: "x", token: "b".repeat(16) }] }));
  assert.throws(() => loadUsers(bad), /repeated/);
});

test("users file: tenants name members and roles; bad tenants are refused", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "users.json");
  const users = [
    { id: "ana", token: "plain-token-for-ana" },
    { id: "ben", token: "plain-token-for-ben" },
  ];
  await writeFile(
    file,
    JSON.stringify({ users, tenants: { acme: { name: "Acme", members: { ana: "admin", ben: "member" } }, "lab-2": {} } }),
  );
  const { tenants } = loadUsers(file);
  assert.deepEqual([...tenants], [
    ["acme", { name: "Acme", members: [["ana", "admin"], ["ben", "member"]] }],
    ["lab-2", { members: [] }],
  ]);
  await writeFile(file, JSON.stringify({ users }));
  assert.equal(loadUsers(file).tenants.size, 0);

  const refused = async (tenantsValue, pattern) => {
    await writeFile(file, JSON.stringify({ users, tenants: tenantsValue }));
    assert.throws(() => loadUsers(file), pattern);
  };
  await refused([], /"tenants" must be an object/);
  await refused({ "no spaces": {} }, /is not letters, digits/);
  await refused({ acme: { name: "" } }, /name must be a string of 1 to 200/);
  await refused({ acme: { members: ["ana"] } }, /members must be an object/);
  await refused({ acme: { members: { zed: "admin" } } }, /names zed, who is not in "users"/);
  await refused({ acme: { members: { ana: "owner" } } }, /must be member or admin/);
});

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** RFC 8291 decryption as the user agent does it, written independently of the sender side. */
function decrypt(body, ua, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]);
  const ikm = hmac(hmac(auth, shared), info).subarray(0, 32);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const sealed = body.subarray(21 + idlen);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  assert.equal(plain.at(-1), 2);
  return plain.subarray(0, -1).toString("utf8");
}

test("Web Push payloads decrypt on the user agent side (RFC 8291)", () => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  const body = encryptPushPayload('{"title":"Hi"}', ua.getPublicKey().toString("base64url"), auth.toString("base64url"));
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decrypt(body, ua, auth), '{"title":"Hi"}');
});

test("VAPID authorization is an ES256 JWT for the push service origin (RFC 8292)", () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey().toString("base64url");
  const priv = ecdh.getPrivateKey().toString("base64url");
  const value = vapidAuthorization("https://push.example.net/send/abc", pub, priv, "mailto:a@example.com", 0);
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(value);
  assert.ok(m, value);
  assert.equal(m[4], pub);
  const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
  assert.deepEqual(claims, { aud: "https://push.example.net", exp: 12 * 3600, sub: "mailto:a@example.com" });
  const point = ecdh.getPublicKey();
  const key = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    format: "jwk",
  });
  const ok = verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3], "base64url"));
  assert.equal(ok, true);
});

test("webhooks refuse private, loopback and link-local targets", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "172.32.0.1", "2001:db8::1"]) assert.equal(isPrivateAddress(a), false, a);
});
