/**
 * Stored-XSS reproduction for the round-2 review (2026-12-09).
 *
 * The reviewer drove the served page in a DOM with a patient name of `x');document.title='XSS1';//`
 * and a customer id of `<img src=x onerror=alert(2)>`, and got both to execute. This replays the
 * same payloads in a real browser against the fixed build and asserts they render inert.
 *
 *   npx tsx scripts/xss-repro.ts
 */
import { chromium } from "playwright-core";
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import Database from "better-sqlite3";

const BASE = "http://127.0.0.1:3107";
const DB = "/tmp/portal-ui/xss.sqlite";
const TOKEN = "xss-internal-token";
try { rmSync(DB, { force: true }); } catch {}

const engine: ChildProcess = spawn("npx", ["tsx", "services/engine/src/main.ts"], {
  cwd: "/tmp/hagz-v3/hagz",
  env: {
    ...process.env,
    ENGINE_PORT: "3107",
    DB_PATH: DB,
    INTERNAL_API_TOKEN: TOKEN,
    PORTAL_SESSION_SECRET: "xss-secret-0123456789abcdef0123456789abcdef",
    LLM_API_KEY: "stub-key",
    LLM_BASE_URL: "http://127.0.0.1:9",
    ALLOW_SELF_SERVE_SIGNUP: "true",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
engine.stdout?.on("data", () => {});
engine.stderr?.on("data", () => {});
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${BASE}/health`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 500));
}

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const stamp = Date.now().toString().slice(-6);
await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة الأمان");
await page.fill("#signup-phone", "+201000008811");
await page.fill("#signup-email", `xss${stamp}@clinic.test`);
await page.fill("#signup-password", "PortalTest123");
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1000);
const clinicId = Number(new URL(page.url()).searchParams.get("clinic_id"));

// Seed the two payloads the reviewer used, straight into the tables the inbox reads.
const db = new Database(DB);
const now = new Date().toISOString();
const insert = db.prepare(
  `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
insert.run("201111111111@c.us", clinicId, "escalate", JSON.stringify({ name: `x');document.title='XSS1';//` }), now, now, 1);
insert.run(`<img src=x onerror=alert(2)>`, clinicId, "welcome", JSON.stringify({ name: "سارة" }), now, now, 0);
db.close();

await page.goto(`${BASE}/portal?clinic_id=${clinicId}&tab=inbox`, { waitUntil: "networkidle" });
await page.waitForTimeout(2500);

const findings: string[] = [];
const images = await page.locator("#conversations-body img").count();
if (images > 0) findings.push(`injected img elements in the table: ${images}`);

const titleBefore = await page.title();
const rowText = await page.locator("#conversations-body").innerText();
if (!rowText.includes("x');document.title='XSS1';//")) findings.push("the name payload did not render as literal text");

// Click every chat button in the table: an inline handler would have executed here.
const buttons = page.locator("#conversations-body button");
const count = await buttons.count();
for (let i = 0; i < count; i++) {
  await buttons.nth(i).click({ force: true }).catch(() => {});
  await page.waitForTimeout(300);
  const closeBtn = page.locator("#chat-modal button").first();
  if (await closeBtn.count()) await closeBtn.click({ force: true }).catch(() => {});
  await page.waitForTimeout(200);
}
const titleAfter = await page.title();
if (titleAfter !== titleBefore) findings.push(`document.title changed after clicking: "${titleBefore}" -> "${titleAfter}"`);

const alerts: string[] = [];
page.on("dialog", (d) => { alerts.push(d.message()); d.dismiss(); });
if (alerts.length) findings.push(`dialogs fired: ${alerts.join(", ")}`);

const handlerAttrs = await page.locator("#conversations-body [onclick]").count();
if (handlerAttrs > 0) findings.push(`inline onclick attributes still present in the table: ${handlerAttrs}`);

console.log(`rows rendered: ${count}`);
console.log(`title before: ${titleBefore} / after: ${titleAfter}`);
console.log(`images in table: ${images}, inline onclick attributes: ${handlerAttrs}`);
console.log(findings.length ? `XSS STILL LIVE: ${findings.join(" | ")}` : "payloads rendered inert");

await browser.close();
engine.kill();
process.exit(findings.length ? 1 : 0);
