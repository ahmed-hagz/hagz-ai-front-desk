/**
 * Install path, end to end, from an empty state (2026-12-09).
 *
 * The deny-by-default portal rewrite is exactly the kind of change that drops a public route and
 * turns a clean install into a dead login page, so this walks the first hour of a fresh deployment:
 * boot on an empty database, the public pages, the first-run signup, the session cookie, the
 * dashboard and its APIs, and the anonymous refusals.
 *
 *   npx tsx scripts/install-path-check.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-install-"));
process.env.DB_PATH = path.join(work, "install.db");
process.env.NODE_ENV = "production";
process.env.PORTAL_SESSION_SECRET = "install-secret-0123456789abcdef0123456789ab";
process.env.INTERNAL_API_TOKEN = "install-internal-token";
process.env.MEDIA_SIGNING_KEY = "install-media-key-0123456789abcdef0123456789";
process.env.GATEWAY_URL = "http://127.0.0.1:9";
process.env.ALLOW_SELF_SERVE_SIGNUP = "false";

const { getDbInstance } = await import("../services/engine/src/db.js");
const { createApp } = await import("../services/engine/src/server.js");

getDbInstance();
const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

let failures = 0;
function report(ok: boolean, label: string, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
}

// 1. Public pages answer on an empty install.
for (const route of ["/health", "/api/health", "/login", "/signup", "/qrcode.min.js", "/tailwind.min.js"]) {
  const res = await fetch(base + route, { redirect: "manual" });
  report(res.status === 200, `public route ${route}`, String(res.status));
}
// /select-clinic lists the clinics for an email, so it needs a session (anonymous gets the login
// redirect). It is checked again with the cookie below.
report((await fetch(base + "/select-clinic?email=x@y.test", { redirect: "manual" })).status === 302, "anonymous /select-clinic redirects to login");

// 2. The login page offers the first-run signup form when no account exists.
const loginHtml = await (await fetch(base + "/login")).text();
report(loginHtml.includes("signup"), "login page shows the signup form on a fresh install");
report(loginHtml.includes("/tailwind.min.js"), "login page loads the local Tailwind build");
report(!loginHtml.includes("cdn.tailwindcss.com"), "no third-party script on the login page");

// 3. Anonymous portal access is refused, and as a redirect for pages / JSON for APIs.
report((await fetch(base + "/portal", { redirect: "manual" })).status === 302, "anonymous /portal redirects to login");
report((await fetch(base + "/api/portal/overview")).status === 401, "anonymous portal API is 401");
report((await fetch(base + "/qr.json")).status === 401, "anonymous QR JSON is 401");

// 4. First-run signup creates the clinic and the owner, and sets an httpOnly cookie.
const signup = await fetch(base + "/api/portal/auth/signup", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name: "عيادة التركيب",
    phone: "+201000007777",
    address: "القاهرة",
    specialty: "عام",
    email: "install-owner@clinic.test",
    password: "install-pass-123",
  }),
});
const cookieHeader = String(signup.headers.get("set-cookie") ?? "");
const cookie = cookieHeader.split(";")[0];
report(signup.status === 200, "first-run signup succeeds with self-serve off", String(signup.status));
report(/HttpOnly/.test(cookieHeader), "session cookie is HttpOnly");
const signupBody = (await signup.json()) as { token?: string; clinic?: { id: number } };
report(signupBody.token === undefined, "signup response carries no token in the body");

// 5. The session reaches the dashboard and its APIs.
const portal = await fetch(base + "/portal", { headers: { Cookie: cookie }, redirect: "manual" });
const portalHtml = await portal.text();
report(portal.status === 200, "dashboard renders with the new session", String(portal.status));
report(portalHtml.includes("appt-row") || portalHtml.includes("id=\"appointments\""), "dashboard HTML has the appointments table");
report(!portalHtml.includes("cdn.tailwindcss.com"), "no third-party script on the dashboard");
for (const api of ["/api/portal/overview", "/api/portal/appointments", "/api/portal/inbox", "/api/portal/handover", "/api/portal/notifications"]) {
  const res = await fetch(base + api, { headers: { Cookie: cookie } });
  report(res.status === 200, `session API ${api}`, String(res.status));
}

const select = await fetch(base + "/select-clinic?email=install-owner@clinic.test", { headers: { Cookie: cookie }, redirect: "manual" });
report(select.status === 200, "select-clinic renders for the signed-in owner", String(select.status));

// 6. Security headers are on every page.
const headers = portal.headers;
report(Boolean(headers.get("content-security-policy")), "CSP header present");
report(headers.get("x-frame-options") === "DENY", "X-Frame-Options DENY");
report(headers.get("referrer-policy") === "no-referrer", "Referrer-Policy no-referrer");
report(Boolean(headers.get("x-content-type-options")), "X-Content-Type-Options present");

// 7. Logout revokes the token server-side (review N3) and answers cleanly with no session.
const beforeLogout = await fetch(base + "/api/portal/overview", { headers: { Cookie: cookie } });
const logout = await fetch(base + "/api/portal/auth/logout", { method: "POST", headers: { Cookie: cookie } });
const afterLogout = await fetch(base + "/api/portal/overview", { headers: { Cookie: cookie } });
const anonLogout = await fetch(base + "/api/portal/auth/logout", { method: "POST" });
report(beforeLogout.status === 200, "session works before logout", String(beforeLogout.status));
report(logout.status === 200, "logout answers 200", String(logout.status));
report(afterLogout.status === 401, "the old cookie is dead after logout", String(afterLogout.status));
report(anonLogout.status === 200, "logout with no session answers 200, not 401", String(anonLogout.status));

// 8. Internal surface fails closed for an anonymous caller.
report((await fetch(base + "/internal/clinic/PNID-1")).status === 401, "internal route refuses an anonymous caller");

server.close();
console.log(`\n${failures === 0 ? "install path: all checks passed" : `install path: ${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
