/**
 * FAQ end to end in the browser: a clinic owner adds, edits and deletes their own Q&A pair,
 * and the list shows exactly what was saved.
 *
 * NOTE: these flows create their account through the portal signup form, which is closed by
 * default (ALLOW_SELF_SERVE_SIGNUP=false). Boot the engine with ALLOW_SELF_SERVE_SIGNUP=true for
 * a run, or the signup tab will not be on the page.
 */
import { chromium } from "playwright-core";

const BASE = process.env.PORTAL_BASE ?? "http://127.0.0.1:3100";
const stamp = Date.now().toString().slice(-6);
const email = `faq${stamp}@clinic.test`;
const password = "PortalTest123";

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, locale: "ar-EG" });
const page = await ctx.newPage();
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
page.on("response", (r) => { if (r.status() >= 400 && r.url().includes("/api/")) errors.push(`http ${r.status()} ${r.url()}`); });
page.on("dialog", async (d) => { console.log("dialog:", d.message()); await d.accept(); });

const shot = async (n: string) => { await page.screenshot({ path: `/downloads/portal-${n}.png`, fullPage: true }); console.log(`shot portal-${n}.png`); };

await page.goto(`${BASE}/login?lang=ar`, { waitUntil: "networkidle" });
await page.click("#tab-btn-signup");
await page.fill("#signup-clinic-name", "عيادة الشفاء للأسنان");
await page.fill("#signup-specialty", "أسنان");
await page.fill("#signup-phone", "+201000008881");
await page.fill("#signup-email", email);
await page.fill("#signup-password", password);
await page.click("#signup-btn");
await page.waitForURL(/\/portal/, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(1500);
const clinicId = Number(new URL(page.url()).searchParams.get("clinic_id"));

await page.click("#nav-btn-knowledge");
await page.waitForTimeout(800);
await shot("20-faq-empty");

await page.click('button:has-text("إضافة سؤال وجواب")');
await page.fill("#faq-title", "هل تقبلون تأمين مصر للتأمين؟");
await page.fill("#faq-keywords", "تأمين، تأمين صحي، insurance");
await page.fill("#faq-answer", "أيوه، بنتعامل مع مصر للتأمين والتأمين الصحي. هات الكارنيه معاك وبنجهز لك الفاتورة للمطالبة.");
await page.click('#add-faq-modal button[type="submit"]');
await page.waitForTimeout(1500);
await shot("21-faq-added");

const listed = await page.locator("#knowledge-list").innerText();
console.log("list shows answer:", listed.includes("بنتهاز") || listed.includes("بنتعامل"));
console.log("list snippet:", listed.replace(/\s+/g, " ").slice(0, 160));

// edit it
await page.click('#knowledge-list button[title="تعديل"]');
await page.waitForTimeout(400);
await page.fill("#faq-answer", "أيوه، بنتعامل مع مصر للتأمين والتأمين الصحي. الكارنيه معاك والفاتورة بنجهزها لك في نفس اليوم.");
await page.click('#add-faq-modal button[type="submit"]');
await page.waitForTimeout(1500);
await shot("22-faq-edited");
const edited = await page.locator("#knowledge-list").innerText();
console.log("edit persisted:", edited.includes("في نفس اليوم"));

// reload: still there, still one item
await page.reload({ waitUntil: "networkidle" });
await page.click("#nav-btn-knowledge");
await page.waitForTimeout(1200);
const afterReload = await page.locator("#knowledge-list").innerText();
console.log("after reload count:", await page.locator("#knowledge-list > div").count(), "| has edited text:", afterReload.includes("في نفس اليوم"));
await shot("23-faq-after-reload");

// delete it (confirm dialog is auto-accepted above)
await page.click('#knowledge-list button[title="حذف"]');
await page.waitForTimeout(1500);
const afterDelete = await page.locator("#knowledge-list").innerText();
console.log("deleted:", afterDelete.includes("لا توجد أسئلة") || (await page.locator("#knowledge-list > div").count()) === 0);
await shot("24-faq-deleted");

console.log("errors:", JSON.stringify(errors));
console.log("CLINIC", clinicId, "EMAIL", email, "PASS", password);
await browser.close();
