/**
 * Mobile rendering sweep: every portal screen at a phone viewport, in Arabic and English.
 *
 * For each screen it reports horizontal overflow (the page scrolls sideways, which on a phone
 * means content is cut off or the layout is broken) and names the widest offenders, then saves
 * a full-page screenshot for a human to judge.
 *
 *   PORTAL_BASE=http://127.0.0.1:3100 OWNER_EMAIL=... OWNER_PASSWORD=... npx tsx scripts/mobile-sweep.ts
 */
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const BASE = process.env.PORTAL_BASE ?? "http://127.0.0.1:3100";
const EMAIL = process.env.OWNER_EMAIL!;
const PASSWORD = process.env.OWNER_PASSWORD!;
const OUT = "/downloads";
mkdirSync(OUT, { recursive: true });

const ROUTES: Array<[string, string]> = [
  ["login", "/login?lang=ar"],
  ["overview", "/portal/overview?lang=ar"],
  ["appointments", "/portal/appointments?lang=ar"],
  ["inbox", "/portal/inbox?lang=ar"],
  ["settings", "/portal/doctors-services?lang=ar"],
  ["faq", "/portal/knowledge-base?lang=ar"],
  ["channels", "/portal/channels?lang=ar"],
  ["analytics", "/portal/analytics?lang=ar"],
  ["overview-en", "/portal/overview?lang=en"],
  ["appointments-en", "/portal/appointments?lang=en"],
];

const VIEWPORTS: Array<[string, number, number]> = [
  ["390", 390, 844],
  ["360", 360, 740],
];

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

for (const [label, width, height] of VIEWPORTS) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: "ar-EG",
  });
  const page = await ctx.newPage();
  // Log in once per viewport.
  await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
  await page.fill("#login-email", EMAIL);
  await page.fill("#login-password", PASSWORD);
  await page.click("#login-btn");
  await page.waitForTimeout(2500);

  for (const [name, route] of ROUTES) {
    if (name === "login") {
      const anon = await ctx.newPage();
      await anon.setViewportSize({ width, height });
      await anon.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
      await anon.screenshot({ path: `${OUT}/mobile-${label}-${name}.png`, fullPage: true });
      const overflow = await anon.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      console.log(`${label}px ${name}: horizontal overflow ${overflow}px (login)`);
      await anon.close();
      continue;
    }
    await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(1200);
    const report = await page.evaluate(() => {
      const vw = window.innerWidth;
      const docOverflow = document.documentElement.scrollWidth - vw;
      const offenders: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > vw + 1) {
          const id = el.id ? `#${el.id}` : "";
          const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
          offenders.push(`${el.tagName.toLowerCase()}${id}${cls} right=${Math.round(r.right)} w=${Math.round(r.width)}`);
        }
      }
      // Elements whose own scroll box hides content (a table that scrolls is fine only if it is
      // inside its own overflow-x container).
      const clipped: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
        if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === "visible" && el.clientWidth > 0) {
          clipped.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} scrollW=${el.scrollWidth} clientW=${el.clientWidth}`);
        }
      }
      const tiny: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("button, a, input, select"))) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.height < 30) tiny.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} h=${Math.round(r.height)}`);
      }
      return { docOverflow, offenders: offenders.slice(0, 8), clipped: clipped.slice(0, 6), tiny: tiny.slice(0, 6) };
    });
    await page.screenshot({ path: `${OUT}/mobile-${label}-${name}.png`, fullPage: true });
    console.log(
      `\n${label}px ${name}: overflow=${report.docOverflow}px offenders=${report.offenders.length} clipped=${report.clipped.length} small-targets=${report.tiny.length}`,
    );
    if (report.docOverflow > 0) console.log("  WIDE:", report.offenders.join(" | "));
    if (report.clipped.length) console.log("  CLIPPED:", report.clipped.join(" | "));
    if (report.tiny.length) console.log("  TINY:", report.tiny.join(" | "));
  }
  await ctx.close();
}
await browser.close();
console.log("\nshots in /downloads/mobile-<viewport>-<screen>.png");
