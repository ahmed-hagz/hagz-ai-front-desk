/**
 * Dashboard and chat-view screenshots for the report (2026-12-09).
 *
 * Boots its own engine and a model stub, creates a clinic through the real signup form, sends two
 * patient messages through the internal event route, then screenshots the dashboard and the chat
 * modal so the UI can be looked at rather than described.
 *
 *   npx tsx scripts/portal-screenshot.ts
 */
import { chromium } from "playwright-core";
import { createServer, type AddressInfo, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const OUT = "/downloads";
const BASE = "http://127.0.0.1:3106";
const DB = "/tmp/portal-ui/shots.sqlite";
const TOKEN = "shots-internal-token";
mkdirSync(OUT, { recursive: true });

const stub: Server = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const reply = {
      intent: "book",
      confidence: 0.95,
      action: "book-something",
      slot: { start_at: "2036-08-10T11:00:00", end_at: "2036-08-10T11:20:00" },
      reply: "حاضر يا فندم، حجزتلك بكرة الساعة ١١ الصبح. تحب أبعتلك التأكيد؟",
      reason: null,
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
const stubPort = (stub.address() as AddressInfo).port;
try { rmSync(DB, { force: true }); } catch {}

const engine: ChildProcess = spawn("npx", ["tsx", "services/engine/src/main.ts"], {
  cwd: "/tmp/hagz-v3/hagz",
  env: {
    ...process.env,
    ENGINE_PORT: "3106",
    DB_PATH: DB,
    INTERNAL_API_TOKEN: TOKEN,
    PORTAL_SESSION_SECRET: "shots-secret-0123456789abcdef0123456789abcdef",
    LLM_API_KEY: "stub-key",
    LLM_BASE_URL: `http://127.0.0.1:${stubPort}`,
    LLM_RETRY_MAX_MS: "200",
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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "ar-EG" });
const page = await ctx.newPage();
const problems: string[] = [];
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error" && !/502|404/.test(m.text())) problems.push(`console: ${m.text()}`); });

const stamp = Date.now().toString().slice(-6);
await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة النور");
await page.fill("#signup-specialty", "أسنان");
await page.fill("#signup-phone", "+201000009906");
await page.fill("#signup-email", `shots${stamp}@clinic.test`);
await page.fill("#signup-password", "PortalTest123");
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1500);
const clinicId = Number(new URL(page.url()).searchParams.get("clinic_id"));

const send = async (text: string) => {
  await fetch(`${BASE}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": TOKEN },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone: "01190000777", msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinicId },
    }),
  });
};
for (const text of ["مساء الخير، عايز أحجز", "اسمي أحمد فتحي", "أيوه أكد"]) await send(text);
await page.waitForTimeout(1200);

await page.goto(`${BASE}/portal?clinic_id=${clinicId}&lang=ar&tab=appointments&filter=all`, { waitUntil: "networkidle" });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/portal-60-dashboard.png`, fullPage: true });
console.log("shot portal-60-dashboard.png");

await page.goto(`${BASE}/portal?clinic_id=${clinicId}&lang=ar&tab=inbox&filter=today`, { waitUntil: "networkidle" });
await page.waitForTimeout(2000);
await page.screenshot({ path: `${OUT}/portal-61-inbox.png`, fullPage: true });
console.log("shot portal-61-inbox.png");

const chatBtn = page.locator("button:has-text('عرض والرد'), button:has-text('Chat & Reply')").first();
if (await chatBtn.count()) {
  await chatBtn.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/portal-62-chat.png`, fullPage: true });
  console.log("shot portal-62-chat.png");
  const bubbleText = await page.locator("#chat-modal-messages").innerText().catch(() => "");
  console.log("chat bubbles:", JSON.stringify(bubbleText.slice(0, 200)));
  if (!bubbleText.trim()) problems.push("the chat modal rendered no messages");
} else {
  problems.push("no chat button on the inbox tab");
}

await browser.close();
engine.kill();
stub.close();
console.log(problems.length ? `PROBLEMS: ${problems.join(" | ")}` : "NO PROBLEMS");
process.exit(problems.length ? 1 : 0);
