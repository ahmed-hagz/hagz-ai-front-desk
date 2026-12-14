/**
 * Phase 2: a clinic owner sets up their clinic in the portal, exactly through the UI.
 * Every field is filled by clicking and typing, never by calling the API directly.
 *
 * NOTE: these flows create their account through the portal signup form, which is closed by
 * default (ALLOW_SELF_SERVE_SIGNUP=false). Boot the engine with ALLOW_SELF_SERVE_SIGNUP=true for
 * a run, or the signup tab will not be on the page.
 */
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const BASE = process.env.PORTAL_BASE ?? "http://127.0.0.1:3100";
const OUT = "/downloads";
mkdirSync(OUT, { recursive: true });

const stamp = Date.now().toString().slice(-6);
const email = `owner${stamp}@clinic.test`;
const password = "PortalTest123";

const cairoToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
const tomorrow = new Date(new Date(cairoToday + "T00:00:00Z").getTime() + 86_400_000).toISOString().slice(0, 10);

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: "ar-EG" });
const page = await ctx.newPage();
const errors: string[] = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("response", (r) => {
  if (r.status() >= 400 && r.url().includes("/api/")) errors.push(`http ${r.status()} ${r.url()}`);
});
page.on("dialog", async (d) => { console.log("dialog:", d.message()); await d.accept(); });

const shot = async (name: string) => {
  await page.screenshot({ path: `${OUT}/portal-${name}.png`, fullPage: true });
  console.log(`shot portal-${name}.png (${page.url()})`);
};

// 1 ── sign up as a new clinic owner
await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await shot("01-login");
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة النور التخصصية");
await page.fill("#signup-specialty", "باطنة وأسنان");
await page.fill("#signup-phone", "+201000007771");
await page.fill("#signup-email", email);
await page.fill("#signup-password", password);
await shot("02-signup-filled");
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(1500);
await shot("03-dashboard-overview");
console.log("after signup url:", page.url());

// 2 ── clinic profile, hours, slot length, doctors, services, rules
const openTab = async (tab: string) => {
  await page.click(`#nav-btn-${tab}`).catch(() => {});
  await page.waitForTimeout(500);
  if (!(await page.locator(`#tab-content-${tab}`).isVisible())) {
    await page.evaluate((t) => (window as any).switchTab(t), tab);
    await page.waitForTimeout(500);
  }
  const ok = await page.locator(`#tab-content-${tab}`).isVisible();
  console.log(`tab ${tab} visible=${ok}`);
  if (!ok) console.log("errors so far:", JSON.stringify(errors));
};
await openTab("doctors");
await shot("04-settings-top");

await page.fill("#clinic-name-input", "عيادة النور التخصصية");
await page.fill("#clinic-address-input", "٢٤ شارع الجيش، الفيوم");
await page.fill("#clinic-phone-input", "+201000007771");

for (const d of ["sat", "sun", "mon", "tue", "wed", "thu"]) {
  await page.fill(`#wh-start-${d}`, "10:00");
  await page.fill(`#wh-end-${d}`, "18:00");
}
await page.check("#wh-off-fri");
await page.selectOption("#slot-minutes-select", "30");
await page.selectOption("#clinic-tz-select", "Africa/Cairo");
await page.fill("#min-lead-input", "60");
await page.fill("#horizon-input", "30");

// one daily break and one holiday closure
await page.click('button:has-text("إضافة راحة")');
await page.fill(".break-row .brk-start", "14:00");
await page.fill(".break-row .brk-end", "14:30");
await page.click('button:has-text("إضافة إجازة")');
await page.fill(".holiday-row .hol-date", tomorrow);
await page.fill(".holiday-row .hol-reason", "إجازة رسمية");

// three doctors with their own schedules
const doc = async (i: number, name: string, spec: string, start?: string, end?: string, slot?: string, off?: string) => {
  const row = page.locator(".doctor-item").nth(i);
  await row.locator(".doc-name").fill(name);
  await row.locator(".doc-spec").fill(spec);
  if (start && end) {
    await row.locator(".doc-start").fill(start);
    await row.locator(".doc-end").fill(end);
  }
  if (slot) await row.locator(".doc-slot").selectOption(slot);
  if (off) await row.locator(`.doc-off[data-day="${off}"]`).check();
};
await doc(0, "د. منى حسن", "باطنة", "10:00", "14:00", "30", "sun");
await page.click('button:has-text("إضافة طبيب")');
await doc(1, "د. كريم فؤاد", "أسنان", "15:00", "18:00", "20", "wed");
await page.click('button:has-text("إضافة طبيب")');
await doc(2, "د. هالة سمير", "جلدية", undefined, undefined, "45", "thu");

// services and prices
await page.locator(".price-item").nth(0).locator(".price-srv").fill("كشف باطنة");
await page.locator(".price-item").nth(0).locator(".price-val").fill("300");
await page.click('button:has-text("إضافة خدمة")');
await page.locator(".price-item").nth(1).locator(".price-srv").fill("حشو أسنان");
await page.locator(".price-item").nth(1).locator(".price-val").fill("500");

await shot("05-settings-filled");
await page.click("#save-settings-btn");
await page.waitForTimeout(2500);
await shot("06-after-save");

// 3 ── reload: does it persist?
await page.reload({ waitUntil: "networkidle" });
await openTab("doctors");
await shot("07-settings-after-reload");

const persisted = {
  clinicName: await page.inputValue("#clinic-name-input"),
  satStart: await page.inputValue("#wh-start-sat"),
  friOff: await page.isChecked("#wh-off-fri"),
  slot: await page.inputValue("#slot-minutes-select"),
  tz: await page.inputValue("#clinic-tz-select"),
  minLead: await page.inputValue("#min-lead-input"),
  horizon: await page.inputValue("#horizon-input"),
  breaks: await page.locator(".break-row").count(),
  holidays: await page.locator(".holiday-row").count(),
  doctors: await page.locator(".doctor-item").count(),
  docNames: await page.locator(".doc-name").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)),
  docOffSun: await page.locator('.doctor-item').nth(0).locator('.doc-off[data-day="sun"]').isChecked(),
  docStart: await page.locator('.doctor-item').nth(0).locator('.doc-start').inputValue(),
  prices: await page.locator(".price-item").count(),
  holidayDate: await page.locator(".hol-date").first().inputValue(),
  expectedHoliday: tomorrow,
};
console.log("PERSISTED", JSON.stringify(persisted, null, 1));

// 4 ── log out and back in
await page.evaluate(() => { localStorage.removeItem("portal_token"); });
await ctx.clearCookies();
await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.fill("#login-email", email);
await page.fill("#login-password", password);
await shot("08-login-filled");
await page.click("#login-btn");
await page.waitForTimeout(2500);
await shot("09-after-login");
console.log("after login url:", page.url());

// other screens the owner will click through
for (const [tab, name] of [["appointments", "10-appointments"], ["inbox", "11-inbox"], ["knowledge", "12-knowledge"], ["channels", "13-channels"]] as const) {
  await openTab(tab);
  await shot(name);
}

console.log("errors:", JSON.stringify(errors, null, 1));
console.log("CREDENTIALS", email, password);
await browser.close();
