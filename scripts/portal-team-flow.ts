/**
 * Staff accounts, driven through the portal UI: owner adds a reception account,
 * sees it persist across a reload, disables and re-enables it, and a signed-in
 * receptionist cannot see the team panel at all.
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
const ownerEmail = `teamowner${stamp}@clinic.test`;
const staffEmail = `reception${stamp}@clinic.test`;
const password = "PortalTest123";

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

const errors: string[] = [];
function watch(page: import("playwright-core").Page) {
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("dialog", async (d) => { errors.push(`dialog: ${d.message()}`); await d.accept(); });
}

const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: "ar-EG" });
const page = await ctx.newPage();
watch(page);
const shot = async (name: string) => {
  await page.screenshot({ path: `${OUT}/portal-${name}.png`, fullPage: true });
  console.log(`shot portal-${name}.png (${page.url()})`);
};

const openTab = async (tab: string) => {
  await page.click(`#nav-btn-${tab}`).catch(() => {});
  await page.waitForTimeout(500);
  if (!(await page.locator(`#tab-content-${tab}`).isVisible())) {
    await page.evaluate((t) => (window as any).switchTab(t), tab);
    await page.waitForTimeout(500);
  }
};

// 1 ── a fresh owner
await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة الفريق");
await page.fill("#signup-specialty", "أسنان");
await page.fill("#signup-phone", "+201000007799");
await page.fill("#signup-email", ownerEmail);
await page.fill("#signup-password", password);
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(1500);
console.log("after signup:", page.url());

// 2 ── the team panel exists on the clinic tab and loads
await openTab("doctors");
await page.waitForFunction(() => {
  const el = document.getElementById("team-list");
  return !!el && !/جاري التحميل|Loading/.test(el.textContent || "");
}, { timeout: 8000 });
await page.locator("#team-list").scrollIntoViewIfNeeded();
await shot("30-team-panel");
const panelBefore = await page.locator("#team-list").innerText();
console.log("team list before:", JSON.stringify(panelBefore));

// 3 ── add a reception account through the form
await page.fill("#team-email", staffEmail);
await page.fill("#team-password", "welcome12345");
await page.locator("#team-list").scrollIntoViewIfNeeded();
await page.click("form:has(#team-email) button[type=submit]");
await page.waitForTimeout(1200);
const afterAdd = await page.locator("#team-list").innerText();
console.log("team list after add:", JSON.stringify(afterAdd));
if (!afterAdd.includes(staffEmail)) errors.push("added reception account did not appear in the list");
await shot("31-team-added");

// 4 ── reload: the account is still there
await page.reload({ waitUntil: "networkidle" });
await openTab("doctors");
await page.waitForTimeout(1200);
const afterReload = await page.locator("#team-list").innerText();
if (!afterReload.includes(staffEmail)) errors.push("reception account vanished after reload");
await page.locator("#team-list").scrollIntoViewIfNeeded();
await shot("32-team-after-reload");

// 5 ── disable it, then enable it again
const row = page.locator("#team-list > div", { hasText: staffEmail });
await row.locator("button").click();
await page.waitForTimeout(1000);
const disabledText = await page.locator("#team-list").innerText();
if (!disabledText.includes("موقوف")) errors.push(`disable did not stick: ${disabledText}`);
await page.locator("#team-list").scrollIntoViewIfNeeded();
await shot("33-team-disabled");

await page.locator("#team-list > div", { hasText: staffEmail }).locator("button").click();
await page.waitForTimeout(1000);
const enabledText = await page.locator("#team-list").innerText();
if (!enabledText.includes("نشط")) errors.push(`enable did not stick: ${enabledText}`);

// 6 ── a signed-in receptionist sees the same dashboard, without the team panel
const staffCtx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: "ar-EG" });
const staffPage = await staffCtx.newPage();
watch(staffPage);
await staffPage.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await staffPage.fill("#login-email", staffEmail);
await staffPage.fill("#login-password", "welcome12345");
await staffPage.click("#login-btn");
await staffPage.waitForURL(/\/portal/, { timeout: 15000 }).catch(() => {});
await staffPage.waitForTimeout(1500);
console.log("staff login url:", staffPage.url());
await staffPage.click("#nav-btn-doctors").catch(() => {});
await staffPage.waitForTimeout(800);
const staffSeesTeam = await staffPage.locator("#team-list").count();
if (staffSeesTeam !== 0) errors.push("receptionist saw the team panel");
await staffPage.screenshot({ path: `${OUT}/portal-34-receptionist-view.png`, fullPage: true });
console.log("shot portal-34-receptionist-view.png");

console.log(errors.length ? `PROBLEMS:\n- ${errors.join("\n- ")}` : "NO PROBLEMS");
await browser.close();
