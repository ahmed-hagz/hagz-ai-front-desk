/**
 * The reminders line on the inbox (2026-12-09): shows how reminders actually went out — approved
 * template, free-form inside the window, still waiting, refused by the provider.
 *
 *   PORTAL_BASE=... OWNER_EMAIL=... OWNER_PASSWORD=... npx tsx scripts/check-reminders-line.ts
 */
import { chromium } from "playwright-core";

const BASE = process.env.PORTAL_BASE ?? "http://127.0.0.1:3100";
const email = process.env.OWNER_EMAIL ?? "";
const password = process.env.OWNER_PASSWORD ?? "";

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto(`${BASE}/portal`, { waitUntil: "domcontentloaded" });
await page.fill('input[type="email"]', email);
await page.fill('input[type="password"]', password);
await page.click('button[type="submit"]');
await page.waitForLoadState("networkidle");
await page.goto(`${BASE}/portal?tab=inbox`, { waitUntil: "networkidle" });
await page.waitForTimeout(1500);
const line = await page.evaluate(() => document.getElementById("reminders-line")?.textContent ?? "");
console.log("reminders line:", line);
await page.screenshot({ path: "/downloads/portal-63-reminders-line.png", fullPage: false });
console.log("shot portal-63-reminders-line.png");
await browser.close();
if (!/3 بقالب معتمد/.test(line) || !/1 رسالة عادية/.test(line) || !/1 مرفوضة/.test(line)) {
  console.error("the line does not show the seeded counts");
  process.exit(1);
}
