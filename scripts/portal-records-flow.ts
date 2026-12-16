/**
 * Clinic-side records, driven through the portal: the first-run checklist, global search,
 * the patient record modal, and moving a booking to another slot.
 *
 * Boots its own engine against a booking-capable model stub so the appointment comes from
 * the bot's real flow.
 */
import { chromium } from "playwright-core";
import { createServer, type AddressInfo, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const OUT = "/downloads";
const BASE = "http://127.0.0.1:3104";
const DB = "/tmp/portal-ui/records.sqlite";
const TOKEN = "records-internal-token";
mkdirSync(OUT, { recursive: true });

const stub: Server = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const reply = {
      intent: "book",
      confidence: 0.95,
      action: "book-something",
      slot: { start_at: "2036-08-09T10:00:00", end_at: "2036-08-09T10:20:00" },
      reply: "حاضر",
      reason: null,
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
const stubPort = (stub.address() as AddressInfo).port;

try {
  rmSync(DB, { force: true });
} catch {}

const engineLog: string[] = [];
const engine: ChildProcess = spawn("npx", ["tsx", "services/engine/src/main.ts"], {
  cwd: "/tmp/hagz-v3/hagz",
  env: {
    ...process.env,
    ENGINE_PORT: "3104",
    DB_PATH: DB,
    INTERNAL_API_TOKEN: TOKEN,
    PORTAL_SESSION_SECRET: "records-secret-0123456789abcdef0123456789abcdef",
    LLM_API_KEY: "stub-key",
    LLM_BASE_URL: `http://127.0.0.1:${stubPort}`,
    LLM_RETRY_MAX_MS: "200",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
engine.stdout?.on("data", (d) => engineLog.push(String(d)));
engine.stderr?.on("data", (d) => engineLog.push(String(d)));

for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`${BASE}/health`);
    if (res.ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: "ar-EG" });
const page = await ctx.newPage();
const problems: string[] = [];
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
page.on("console", (m) => {
  if (m.type() === "error" && !/502|404/.test(m.text())) problems.push(`console: ${m.text()}`);
});
page.on("dialog", async (d) => { problems.push(`dialog: ${d.message()}`); await d.accept(); });

const shot = async (name: string) => {
  await page.screenshot({ path: `${OUT}/portal-${name}.png`, fullPage: true });
  console.log(`shot portal-${name}.png`);
};

const stamp = Date.now().toString().slice(-6);
await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة الملفات");
await page.fill("#signup-specialty", "أسنان");
await page.fill("#signup-phone", "+201000008802");
await page.fill("#signup-email", `records${stamp}@clinic.test`);
await page.fill("#signup-password", "PortalTest123");
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1500);
const clinicId = Number(new URL(page.url()).searchParams.get("clinic_id"));
console.log("clinic id:", clinicId);

// 1 ── the checklist is on screen for a clinic that is not set up yet
await page.waitForTimeout(800);
const checklistVisible = await page.locator("#setup-checklist").isVisible();
const progress = await page.locator("#setup-progress").innerText().catch(() => "");
console.log("checklist visible:", checklistVisible, "progress:", progress);
if (!checklistVisible) problems.push("the setup checklist is not shown for a brand-new clinic");
await shot("50-setup-checklist");

// 2 ── a booking through the bot, so there is a real appointment to work with
const send = async (text: string) => {
  const res = await fetch(`${BASE}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": TOKEN },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone: "01190000123", msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinicId },
    }),
  });
  return res.json().catch(() => ({}));
};
for (const text of ["عايز أحجز", "تمام", "اسمي أحمد فتحي", "أيوه أكد"]) {
  const r: any = await send(text);
  console.log(`"${text}" →`, JSON.stringify(r).slice(0, 80));
}
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(1500);

// 3 ── search by the patient's name, open the record
await page.fill("#global-search", "أحمد");
await page.waitForTimeout(1200);
const searchText = await page.locator("#search-results").innerText();
console.log("search:", JSON.stringify(searchText.slice(0, 160)));
if (!/أحمد/.test(searchText)) problems.push("search found nothing for the patient's name");
await shot("51-search-results");

await page.locator("#search-results button").first().click();
await page.waitForTimeout(1200);
const patientBody = await page.locator("#patient-modal-body").innerText();
console.log("patient record:", JSON.stringify(patientBody.slice(0, 200)));
if (!/2036-08-09/.test(patientBody)) problems.push("the patient record does not list the booking");
await shot("52-patient-record");

// 4 ── move the booking
await page.click("#patient-modal button:has-text('✕')");
await page.waitForTimeout(400);
await page.locator("button:has-text('كل الحجوزات')").first().click().catch(() => {});
await page.waitForTimeout(800);
const rescheduleBtn = page.locator("button:has-text('تأجيل')").first();
const hadButton = await rescheduleBtn.count();
if (!hadButton) problems.push("no reschedule button on the appointment row");
await rescheduleBtn.click();
await page.waitForTimeout(1500);
const slotButtons = await page.locator("#reschedule-slots button").count();
console.log("slot buttons:", slotButtons);
await shot("53-reschedule-modal");
if (slotButtons === 0) problems.push("the reschedule modal offered no slots");

const targetSlot = page.locator("#reschedule-slots button").nth(1);
const targetTime = await targetSlot.getAttribute("data-slot");
await targetSlot.click();
await page.waitForTimeout(2500);
console.log("moved to:", targetTime, "url:", page.url());
await page.goto(`${BASE}/portal?clinic_id=${clinicId}&lang=ar&tab=appointments`, { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
await page.fill("#global-search", "أحمد");
await page.waitForTimeout(1200);
await page.locator("#search-results button").first().click();
await page.waitForTimeout(1200);
const movedBody = await page.locator("#patient-modal-body").innerText();
const hhmm = String(targetTime || "").slice(11, 16);
console.log("record after move:", JSON.stringify(movedBody.slice(0, 200)), "expected time:", hhmm);
if (!movedBody.includes(hhmm)) problems.push(`the booking did not move to ${hhmm}: ${movedBody.slice(0, 120)}`);
await shot("54-after-reschedule");

console.log(problems.length ? `PROBLEMS:\n- ${problems.join("\n- ")}` : "NO PROBLEMS");
await browser.close();
engine.kill();
stub.close();
process.exit(0);
