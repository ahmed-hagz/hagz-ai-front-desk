/**
 * Stored-XSS regression test (review round 3, item 3).
 *
 * The round-2 review executed script through a patient-typed name in the dashboard. The fix builds
 * the inbox table as DOM nodes and keeps every row value out of inline handlers. This test exists so
 * that a sink coming back turns CI red, not so that a green run means "no XSS anywhere".
 *
 * Two layers:
 *   1. A source scan: no data value may be interpolated into an inline handler, and no escaped
 *      value may be put inside one either (escaping does not help in a JS string context).
 *   2. A live page: the served /dashboard is driven in a real DOM (jsdom) against a running engine
 *      with the reviewer's payloads seeded into the tables the page reads, its own renderers called
 *      and every clickable element clicked.
 *
 * Runs without a browser: `npm run test:xss`, and as part of `npm test`.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JSDOM, VirtualConsole } from "jsdom";

const REPO = path.resolve(import.meta.dirname, "../..");
const work = mkdtempSync(path.join(tmpdir(), "afd-xss-"));
const DB = path.join(work, "xss.db");
const PORT = 3300 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

const NAME_PAYLOAD = `x');document.title='XSS1';//`;
const IMG_PAYLOAD = `<img src=x onerror=document.title='IMG2'>`;

let engine: ChildProcess | null = null;
let cookie = "";
let clinicId = 0;

before(async () => {
  engine = spawn("npx", ["tsx", "services/engine/src/main.ts"], {
    cwd: REPO,
    env: {
      ...process.env,
      ENGINE_PORT: String(PORT),
      DB_PATH: DB,
      INTERNAL_API_TOKEN: "xss-ci-token-0123456789abcdef01234567",
      PORTAL_SESSION_SECRET: "xss-ci-secret-0123456789abcdef0123456789abcdef",
      LLM_API_KEY: "stub-key",
      LLM_BASE_URL: "http://127.0.0.1:9",
      ALLOW_SELF_SERVE_SIGNUP: "true",
    },
    stdio: ["ignore", "ignore", "ignore"],
    // Own process group, so the whole tsx tree dies with the test (killing npx alone leaves it).
    detached: true,
  });
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }

  const signup = await fetch(`${BASE}/api/portal/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "عيادة الأمان",
      phone: "+201000008877",
      email: "xss-ci@clinic.test",
      password: "PortalTest123",
    }),
  });
  assert.equal(signup.status, 200, "the test could not create its clinic");
  const setCookie = signup.headers.get("set-cookie") ?? "";
  cookie = setCookie.split(";")[0];
  assert.ok(cookie.includes("="), "no session cookie was issued");

  let db: any;
  try {
    db = (await import("better-sqlite3")).default(DB);
  } catch (e: any) {
    assert.fail(`could not open the seeded database: ${e.message}`);
  }
  const row = db.prepare("SELECT id FROM clinic ORDER BY id DESC LIMIT 1").get() as { id: number };
  clinicId = row.id;
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  try {
    insert.run("201111111111@c.us", clinicId, "escalate", JSON.stringify({ name: NAME_PAYLOAD }), now, now, 1);
    insert.run(IMG_PAYLOAD, clinicId, "welcome", JSON.stringify({ name: "سارة" }), now, now, 0);
  } catch (e: any) {
    assert.fail(`could not seed the payloads (clinic ${clinicId}): ${e.message}`);
  }
  db.close();
});

after(() => {
  try {
    if (engine?.pid) process.kill(-engine.pid, "SIGKILL");
  } catch {
    engine?.kill("SIGKILL");
  }
  rmSync(work, { recursive: true, force: true });
});

test("no data value is interpolated into an inline handler (source scan)", () => {
  const src = readFileSync(path.join(REPO, "services/engine/src/dashboard.ts"), "utf8");
  const lines = src.split("\n");
  const handlerAttr = /on(?:click|change|input|submit|keyup|keydown|error|load)\s*=\s*(\\?)"([^"]*)\1/g;
  const offences: string[] = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(handlerAttr)) {
      const value = m[2] ?? "";
      // A runtime value inside the handler: an interpolation, a concatenation, or a helper that
      // escapes HTML (escaping does nothing in a JS string context, so its presence is the smell).
      if (value.includes("${") || /["'`]\s*\+/.test(value) || /escape(?:Html|Attr)\s*\(/.test(value)) {
        offences.push(`line ${i + 1}: ${m[0].trim().slice(0, 120)}`);
      }
    }
  });
  // The same rule, for a handler attached from script instead of written as an attribute.
  const dynamicAttach = [
    /setAttribute\s*\(\s*['"`]on[a-z]+['"`]\s*,\s*[^)]*(?:\+|\$\{)/,
    /\.on(?:click|change|input|submit|keyup|keydown|error|load)\s*=\s*[^;]*(?:\+|\$\{)/,
  ];
  lines.forEach((line, i) => {
    if (line.trim().startsWith("*") || line.trim().startsWith("//")) return;
    if (dynamicAttach.some((re) => re.test(line))) {
      offences.push(`line ${i + 1} (handler attached from script): ${line.trim().slice(0, 120)}`);
    }
  });
  assert.deepEqual(offences, [], `a value is interpolated into an inline handler again:\n${offences.join("\n")}`);
});

test("the served dashboard renders the payloads inert (jsdom, real engine)", async () => {
  const pageUrl = `${BASE}/portal?clinic_id=${clinicId}&tab=inbox`;
  const html = await (await fetch(pageUrl, { headers: { cookie } })).text();
  assert.ok(html.includes("conversations-body"), "the dashboard did not render its inbox table");
  assert.equal(/<img[^>]*onerror/i.test(html), false, "a payload was written into the served HTML unescaped");

  const dom = await new Promise<JSDOM>((resolve, reject) => {
    const d = new JSDOM(html, {
      url: pageUrl,
      runScripts: "dangerously",
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole().on("jsdomError", () => {}),
      beforeParse(window) {
        (window as any).__alerts = [];
        window.alert = (m?: unknown) => { (window as any).__alerts.push(String(m)); };
        window.confirm = () => true;
        window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
        // jsdom implements no scrolling. Every browser that runs this dashboard has
        // scrollIntoView, so this belongs in the test environment, not behind a guard in the page
        // (2026-12-10).
        (window as any).Element.prototype.scrollIntoView = function scrollIntoView() {};
        (window as any).HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
        (window as any).fetch = async (input: any, init: any = {}) => {
          const url = new URL(typeof input === "string" ? input : input.url, BASE).toString();
          const headers = new Headers(init.headers ?? {});
          headers.set("cookie", cookie);
          return fetch(url, { ...init, headers });
        };
      },
    });
    d.window.addEventListener("load", () => resolve(d));
    setTimeout(() => resolve(d), 8000);
    d.window.addEventListener("error", (e) => reject(e.error ?? new Error("page error")));
  });

  const win = dom.window as any;
  const doc = win.document;
  const titleBefore = doc.title;

  // Call the page's own renderers, the way the reviewer did.
  for (const fn of ["renderConversationsTable", "renderNotifList", "loadConversations", "loadHandover", "loadNotifications", "loadTeam"]) {
    if (typeof win[fn] === "function") {
      try { await win[fn](); } catch {}
    }
  }
  await new Promise((r) => setTimeout(r, 500));

  const body = doc.getElementById("conversations-body");
  assert.ok(body, "the inbox table body is missing");
  assert.equal(body!.querySelectorAll("img").length, 0, "a payload became an element inside the inbox table");
  assert.equal(body!.querySelectorAll("[onclick],[onerror],[onload]").length, 0, "an inline handler is back inside the table rows");
  assert.ok(body!.textContent?.includes(NAME_PAYLOAD), "the name payload did not render as literal text");
  assert.ok(body!.textContent?.includes(IMG_PAYLOAD), "the id payload did not render as literal text");

  // Click everything clickable on the page.
  const clickable = Array.from(doc.querySelectorAll("button, [data-act], a[href^='#'], input[type=checkbox]")) as any[];
  for (const el of clickable) {
    try { el.click(); } catch {}
  }
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(doc.title, titleBefore, `clicking changed the document title: "${titleBefore}" -> "${doc.title}"`);
  const badAlerts = (win.__alerts as string[]).filter((m) => /xss|img2|1|2/i.test(m) && m.length < 6);
  assert.deepEqual(badAlerts, [], "a payload fired a dialog");
  assert.ok(clickable.length > 20, `only ${clickable.length} clickable elements were found, the page probably did not render`);
  dom.window.close();
});
