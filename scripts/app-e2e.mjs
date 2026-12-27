/**
 * Browser check of chlorofil-app on this API (scripts/app-check.sh copies it into the app's
 * `e2e/` so `@playwright/test` resolves from the app). BASE_URL is the app (its `/api` proxied to
 * this server), API_URL this server. Steps: the seeded workspace loads, the counter counts up,
 * the count reaches the server, a fresh browser context shows it, no console errors and no
 * failed request beyond the expected ones (`EXPECTED_MISSES`).
 */
import { chromium } from "@playwright/test";

const BASE_URL = process.env.BASE_URL;
const API_URL = process.env.API_URL;
const WS = "0b0e6a52-6c1c-4c5e-9f0e-0d7a2d6d7f11";
const results = [];
/**
 * 404s that are expected: during the first load (A1) any read of the workspace, which does not
 * exist until the client seeds it; at any time the deployment's optional runtime config
 * (decision 96).
 */
const expectedMiss = ({ status, path, step }) =>
  status === 404 && (path === "/config.json" || (step === "A1" && path.startsWith(`/api/workspaces/${WS}/`)));
let step = "A1";

async function check(id, fn) {
  try {
    const r = await fn();
    const ok = r === true || r?.ok === true;
    results.push(ok);
    console.log(`${ok ? "PASS" : "FAIL"}  ${id}${r?.detail ? `  — ${r.detail}` : ""}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${id}  — threw: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

/**
 * The counter titled "Cups of coffee" as the server stores it, else undefined. On 0.7 the app's
 * backend directory creates the first workspace with an id of its own (decision 250; the mount's
 * `workspaceId` is only the offline fallback, decision 321), so the counter is looked up in every
 * workspace the server lists.
 */
async function serverCount() {
  const list = await fetch(`${API_URL}/workspaces`);
  if (!list.ok) return undefined;
  for (const { id } of (await list.json()).items) {
    const res = await fetch(`${API_URL}/workspaces/${id}/sync/pull`);
    if (!res.ok) continue;
    const { changes } = await res.json();
    const count = changes.find((r) => r.title === "Cups of coffee" && !r.deleted)?.data?.count;
    if (count !== undefined) return count;
  }
  return undefined;
}

/** Opens the "Cups of coffee" counter's full view on `page`; resolves its count text. */
async function openCounter(page) {
  await page.goto(BASE_URL, { waitUntil: "networkidle" });
  const tile = page.locator("main article[data-chlorofil-card]", { hasText: "Cups of coffee" });
  await tile.waitFor({ timeout: 15000 });
  await tile.getByRole("button", { name: "Open", exact: true }).click();
  const count = page.locator('main output[aria-label="Count"]');
  await count.waitFor({ timeout: 5000 });
  return count;
}

// Headed with E2E_HEADED=1 (a local display), else headless (CI).
const browser = await chromium.launch({ headless: process.env.E2E_HEADED !== "1" });
const errors = [];
const failed = [];
/** Records the page's console errors (not the browser's own "Failed to load resource" lines) and failed responses. */
function watch(page) {
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("response", (r) => {
    if (r.status() >= 400) {
      failed.push({ status: r.status(), method: r.request().method(), path: new URL(r.url()).pathname, step });
    }
  });
}
try {
  const first = await browser.newContext();
  const page = await first.newPage();
  watch(page);
  let before = NaN;
  await check("A1 the seeded workspace loads from the API and the counter opens", async () => {
    const count = await openCounter(page);
    before = Number(await count.innerText());
    return { ok: Number.isFinite(before), detail: `count ${before}` };
  });
  step = "A2";
  await check("A2 Add one counts up and reaches the server", async () => {
    await page.getByRole("button", { name: "Add one" }).click();
    let stored;
    for (let i = 0; i < 100 && stored !== before + 1; i++) {
      stored = await serverCount();
      if (stored !== before + 1) await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: stored === before + 1, detail: `server count ${stored}` };
  });
  await check("A3 a fresh browser context shows the stored count", async () => {
    const other = await (await browser.newContext()).newPage();
    watch(other);
    const text = await (await openCounter(other)).innerText();
    return { ok: Number(text) === before + 1, detail: `count ${text}` };
  });
  await check("A4 no console errors", () => ({ ok: errors.length === 0, detail: errors.join(" | ").slice(0, 400) }));
  await check("A5 no unexpected failed requests", () => {
    const text = (list) => list.map((f) => `${f.step} ${f.status} ${f.method} ${f.path}`).join(" | ").slice(0, 400);
    const unexpected = failed.filter((f) => !expectedMiss(f));
    return { ok: unexpected.length === 0, detail: unexpected.length ? text(unexpected) : `expected: ${text(failed)}` };
  });
} finally {
  await browser.close();
}
const failures = results.filter((ok) => !ok).length;
console.log(`\napp-e2e: ${results.length - failures}/${results.length} passed`);
process.exit(failures ? 1 : 0);
