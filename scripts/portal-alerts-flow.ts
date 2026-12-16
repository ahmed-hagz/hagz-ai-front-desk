/**
 * Alerts end to end, in a real browser: a booking notification, a skipped-message
 * counter, and the handover queue with the WhatsApp 24-hour window.
 *
 * Boots its own engine on port 3102 against a booking-capable model stub, so the booking
 * comes from the engine's own flow (not from an inserted row), then flips the stub to
 * "no answer" to produce a real skipped message.
 */
import { chromium } from "playwright-core";
import { createServer, type AddressInfo, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const OUT = "/downloads";
const BASE = "http://127.0.0.1:3102";
const DB = "/tmp/portal-ui/alerts.sqlite";
const TOKEN = "alerts-internal-token";
mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- model stub
let stubMode: "book" | "silent" = "book";
const stub: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (stubMode === "silent") {
      res.setHeader("Content-Type", "application/json");
      res.end("");
      return;
    }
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

// ---------------------------------------------------------------- engine
try {
  rmSync(DB, { force: true });
} catch {}
let engine: ChildProcess | undefined;
const engineLog: string[] = [];
function startEngine(): ChildProcess {
  const child = spawn("npx", ["tsx", "services/engine/src/main.ts"], {
    cwd: "/tmp/hagz-v3/hagz",
    env: {
      ...process.env,
      ENGINE_PORT: "3102",
      DB_PATH: DB,
      INTERNAL_API_TOKEN: TOKEN,
      PORTAL_SESSION_SECRET: "alerts-secret-0123456789abcdef0123456789abcdef",
      LLM_API_KEY: "stub-key",
      LLM_BASE_URL: `http://127.0.0.1:${stubPort}`,
      LLM_RETRY_MAX_MS: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => engineLog.push(String(d)));
  child.stderr?.on("data", (d) => engineLog.push(String(d)));
  return child;
}

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("engine did not start:\n" + engineLog.join("").slice(-2000));
}

engine = startEngine();
await waitForHealth();

// ---------------------------------------------------------------- browser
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

const shot = async (name: string) => {
  await page.screenshot({ path: `${OUT}/portal-${name}.png`, fullPage: true });
  console.log(`shot portal-${name}.png`);
};

const stamp = Date.now().toString().slice(-6);
const email = `alerts${stamp}@clinic.test`;

await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة التنبيهات");
await page.fill("#signup-specialty", "أسنان");
await page.fill("#signup-phone", "+201000008801");
await page.fill("#signup-email", email);
await page.fill("#signup-password", "PortalTest123");
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1200);
const clinicId = Number(new URL(page.url()).searchParams.get("clinic_id"));
console.log("clinic id:", clinicId, page.url());

const send = async (phone: string, text: string) => {
  const res = await fetch(`${BASE}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": TOKEN },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinicId },
    }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

// 1 ── a real booking through the bot
const patient = "01190000001";
for (const text of ["عايز أحجز", "الموعد ده تمام", "اسمي أحمد", "أيوه أكد"]) {
  const r = await send(patient, text);
  console.log(`booking turn "${text}" →`, r.status, JSON.stringify(r.body).slice(0, 120));
}
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(1500);
const badge = await page.locator("#notif-count").innerText();
const replies = await page.locator("#kpi-bot-replies").innerText();
const skippedLine = await page.locator("#kpi-skipped").innerText();
console.log("bell badge:", badge, "| bot replies:", replies, "| skipped line:", skippedLine);
if (badge === "0") problems.push("no notification after a booking");
await page.click("#notif-bell");
await page.waitForTimeout(600);
await shot("40-notifications-panel");
const panelText = await page.locator("#notif-list").innerText();
console.log("panel:", JSON.stringify(panelText.slice(0, 200)));
if (!/حجز/.test(panelText)) problems.push("the booking notification is not in the panel");

// 2 ── a patient message the bot cannot answer
stubMode = "silent";
const skipped = await send("01190000002", "فيه دكتور أسنان بكرة الصبح؟");
console.log("silent-mode turn →", skipped.status, JSON.stringify(skipped.body).slice(0, 120));
stubMode = "book";
await page.waitForTimeout(300);
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(1500);
const skippedLine2 = await page.locator("#kpi-skipped").innerText();
const skippedClass = await page.locator("#kpi-skipped").getAttribute("class");
console.log("skipped line after:", skippedLine2, "| class:", skippedClass);
if (!/لم يرد عليها/.test(skippedLine2)) problems.push(`skipped counter did not move: ${skippedLine2}`);

// 3 ── staff take over a chat, then the patient writes again
const take = await page.evaluate(async (phone) => {
  const res = await fetch(`/api/conversations/${phone}/takeover`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enable: true }),
  });
  return res.status;
}, patient);
console.log("takeover status:", take);
await send(patient, "ممكن أغير الميعاد؟");
await page.waitForTimeout(300);

// 4 ── the queue
await page.click("#nav-btn-inbox");
await page.waitForTimeout(2000);
const queueText = await page.locator("#handover-list").innerText();
console.log("queue:", JSON.stringify(queueText.slice(0, 400)));
if (!queueText.includes("ممكن أغير الميعاد")) problems.push("the takeover message is missing from the queue");
if (!/مهلة|نافذة|ساعة/.test(queueText)) problems.push("no WhatsApp window shown in the queue");
await shot("41-handover-queue");

// 5 ── English pass on the same screen
await page.goto(`${BASE}/portal?clinic_id=${clinicId}&lang=en&tab=inbox`, { waitUntil: "networkidle" });
await page.waitForTimeout(2000);
const enQueue = await page.locator("#handover-list").innerText();
console.log("queue (en):", JSON.stringify(enQueue.slice(0, 300)));
if (!/window|Waiting|Needed/i.test(enQueue)) problems.push("English queue labels missing");
await shot("42-handover-queue-en");

console.log(problems.length ? `PROBLEMS:\n- ${problems.join("\n- ")}` : "NO PROBLEMS");
await browser.close();
engine?.kill();
stub.close();
process.exit(0);
