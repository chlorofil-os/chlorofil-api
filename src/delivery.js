/**
 * Notification transport: the engine hands every delivery record here (`setTransport`).
 *
 * - `inApp`: nothing to send (the engine already put it in the inbox and on `/me/stream`).
 * - `webhook`: POST of the engine-signed body (`X-Chlorofil-Signature`) to the channel's HTTPS URL.
 *   Private, loopback and link-local targets are refused unless API_WEBHOOK_ALLOW_PRIVATE=true.
 * - `webPush`: RFC 8291 `aes128gcm` encryption and RFC 8292 VAPID with API_VAPID_PUBLIC_KEY /
 *   API_VAPID_PRIVATE_KEY (base64url, raw P-256 point and scalar) and API_VAPID_SUBJECT; a
 *   subscription the push service reports gone (404 / 410) is dropped.
 *
 * Sends are fire-and-forget: a failure is logged, never retried, and never fails the write.
 */
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { dropPushSubscription, pushSubscriptionOf, setTransport } from "./engine.js";

const TIMEOUT_MS = 10_000;

/** Installs the transport. `options.allowPrivate` lets webhooks reach private addresses. */
export function installTransport(options = {}) {
  const allowPrivate = options.allowPrivate ?? process.env.API_WEBHOOK_ALLOW_PRIVATE === "true";
  setTransport((record) => {
    const send =
      record.kind === "webhook"
        ? webhook(record, allowPrivate)
        : record.kind === "webPush"
          ? webPush(record)
          : undefined;
    send?.catch((error) =>
      console.error(`delivery ${record.kind} ${record.channelId ?? ""} failed: ${String(error)}`),
    );
  });
}

/** Whether `address` is loopback, private, link-local, CGNAT or unspecified (IPv4 or IPv6). */
export function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

async function webhook(record, allowPrivate) {
  const url = new URL(record.url);
  if (url.protocol !== "https:") throw new Error("webhook URL must be https");
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
    if (addresses.some(isPrivateAddress)) throw new Error(`webhook target ${url.hostname} is a private address`);
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...record.headers },
    body: record.body,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`webhook answered ${res.status}`);
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/**
 * RFC 8291 message encryption: `payload` for the subscription keys `p256dh` (the user agent's
 * public point) and `auth`, as one `aes128gcm` record (RFC 8188). `salt` and `sender` (an ECDH
 * object with keys) default to fresh random ones.
 */
export function encryptPushPayload(payload, p256dh, auth, salt = randomBytes(16), sender) {
  if (!sender) {
    sender = createECDH("prime256v1");
    sender.generateKeys();
  }
  const uaPublic = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  const asPublic = sender.getPublicKey();
  const shared = sender.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo).subarray(0, 32);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const plain = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([2])]);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** RFC 8292 VAPID `Authorization` header value for the push service at `endpoint`. */
export function vapidAuthorization(endpoint, publicKey, privateKey, subject, now = Date.now()) {
  const point = Buffer.from(publicKey, "base64url");
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64u(point.subarray(1, 33)),
      y: b64u(point.subarray(33, 65)),
      d: privateKey,
    },
    format: "jwk",
  });
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${publicKey}`;
}

async function webPush(record) {
  const sub = pushSubscriptionOf(record.user, record.endpoint);
  const publicKey = process.env.API_VAPID_PUBLIC_KEY;
  const privateKey = process.env.API_VAPID_PRIVATE_KEY;
  if (!sub || !publicKey || !privateKey) return;
  const payload = JSON.stringify(record.payload ?? { title: record.notificationKind, body: record.text });
  const body = encryptPushPayload(payload, sub.keys.p256dh, sub.keys.auth);
  const subject = process.env.API_VAPID_SUBJECT ?? "mailto:chlorofil-api@localhost";
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Authorization: vapidAuthorization(sub.endpoint, publicKey, privateKey, subject),
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404 || res.status === 410) {
    dropPushSubscription(record.user, record.endpoint);
    throw new Error(`push subscription gone (${res.status})`);
  }
  if (!res.ok) throw new Error(`push service answered ${res.status}`);
}
