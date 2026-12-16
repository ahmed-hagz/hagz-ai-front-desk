import { DatabaseSync } from "node:sqlite";
import { logOutbound } from "./logRecipient.js";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const BROWSER_PROOF_MAX_AGE_DAYS = 30;
export const SEND_PATHS = ["bot_reply", "bot_fallback", "reminder", "staff", "booking_alert", "takeover_alert", "internal_api"] as const;
export type SendPath = (typeof SEND_PATHS)[number];
export type OutboundRoute = { clinic: number; scope: string; transport: "browser" | "cloud" };
export type TemplateSpec = { name: string; language: string; values: string[] };
type Request = { clinic: number; route: OutboundRoute | null; recipient: string; path: SendPath; text: string; template?: boolean | TemplateSpec; testBlocked?: boolean };

/** Full phone or exact LID only. Imports, contact maps and aliases do not create permission. */
export function recipientKey(value: string): string | null {
  const input = value.trim().toLowerCase();
  if (/^[1-9]\d{7,19}@lid$/.test(input)) return input;
  const match = /^\+?([1-9]\d{7,14})(?:@(?:c\.us|s\.whatsapp\.net))?$/.exec(input);
  return match?.[1] ?? null;
}

function withinAge(timestampMs: number, now: number, maxAgeMs: number): boolean {
  return Number.isFinite(timestampMs) && timestampMs <= now && now - timestampMs < maxAgeMs;
}

export function insideOutboundWindow(timestampMs: number, now = Date.now()): boolean {
  return withinAge(timestampMs, now, DAY_MS);
}

/** Gateway-local proof and audit. No HTTP handler exposes a proof writer. */
export function createOutboundGate(file = ":memory:", now = Date.now, transportSend?: (route: OutboundRoute, verifiedTarget: string, text: string, template?: TemplateSpec) => Promise<void>, blockRecipient = (_value: string) => false) {
  if (file !== ":memory:") {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, "a", 0o600));
  }
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS inbound_proof (
      scope TEXT NOT NULL, clinic INTEGER NOT NULL, recipient TEXT NOT NULL, target TEXT NOT NULL,
      at_ms INTEGER NOT NULL, PRIMARY KEY(scope,clinic,recipient));
    CREATE TABLE IF NOT EXISTS refused_send (
      id INTEGER PRIMARY KEY, clinic INTEGER NOT NULL, recipient TEXT NOT NULL, path TEXT NOT NULL,
      at_ms INTEGER NOT NULL, reason TEXT NOT NULL);`);
  const write = db.prepare(`INSERT INTO inbound_proof(scope,clinic,recipient,target,at_ms) VALUES (?,?,?,?,?)
    ON CONFLICT(scope,clinic,recipient) DO UPDATE SET target=excluded.target,at_ms=excluded.at_ms
    WHERE excluded.at_ms >= inbound_proof.at_ms`);
  const read = db.prepare(`SELECT target,at_ms FROM inbound_proof WHERE scope=? AND clinic=? AND recipient=?`);
  const audit = db.prepare(`INSERT INTO refused_send(clinic,recipient,path,at_ms,reason) VALUES (?,?,?,?,?)`);
  return {
    close() { db.close(); },
    remember(route: OutboundRoute, from: string, at: number) {
      const key = recipientKey(from);
      if (!key || !insideOutboundWindow(at, now())) return false;
      write.run(route.scope, route.clinic, key, from, at);
      return true;
    },
    // The only caller of either raw transport sender. Every branch validates stored proof before
    // invoking the capability, and an audit write error fails closed without sending anything.
    async deliver(req: Request) {
      const key = recipientKey(req.recipient);
      const current = now();
      const proof = req.route && key ? read.get(req.route.scope, req.route.clinic, key) : undefined;
      const spec = req.template && typeof req.template === "object" ? req.template : null;
      const templatesEnabled = process.env.WHATSAPP_TEMPLATES === "1";
      // Two cases, never one dead end (2026-12-16). Inside the 24-hour window a free-text message goes
      // as it always did. Outside it, only a template may leave, and a template needs a name, a
      // language and an approved body: a request without them is refused as "no_template_configured"
      // rather than reported as an empty window. Templates are behind WHATSAPP_TEMPLATES=1 until the
      // wording is approved, and they exist only on the Cloud transport.
      const templateReason = !templatesEnabled ? "outbound_templates_disabled"
        : !spec || !spec.name || !spec.language ? "no_template_configured"
        : req.route && req.route.transport !== "cloud" ? "template_requires_cloud"
        : null;
      const reason = !String(req.text ?? "").trim() && !spec ? "outbound_empty_body"
        : req.testBlocked ? "outbound_test_mode" : !req.route || req.route.clinic !== req.clinic ? "outbound_clinic_mismatch"
        : blockRecipient(req.recipient) ? "fixture_recipient"
        : req.template ? templateReason
        : !proof ? "no_prior_inbound"
        : req.route.transport === "cloud" && !insideOutboundWindow(Number(proof.at_ms), current) ? "cloud_window_closed"
        : req.route.transport === "browser" && !withinAge(Number(proof.at_ms), current, BROWSER_PROOF_MAX_AGE_DAYS * DAY_MS) ? "browser_proof_expired"
        : null;
      if (reason) {
        audit.run(req.clinic, key ?? req.recipient.slice(0, 100), req.path, current, reason);
        return { ok: false as const, reason };
      }
      // A template goes to the number the request names (2026-12-16): outside the window there is no
      // inbound proof to take a target from, and that is the whole reason a template exists. A text
      // send still uses the proven target, never the raw request.
      const target = String(proof?.target ?? (spec ? recipientKey(req.recipient) ?? req.recipient : ""));
      if (!transportSend) throw new Error("WhatsApp transport not installed");
      // Every outbound names its recipient (2026-12-14: without this, an unintended send could only
      // be narrowed to a set of chats, never identified). A browser send is logged by the browser
      // sender it hands off to; a cloud send never reaches that sender, so it is logged here.
      if (req.route!.transport === "cloud") {
        logOutbound(target, spec ? `template:${spec.name}` : req.text, { path: req.path, clinic: req.clinic });
      }
      try {
        await transportSend(req.route!, target, req.text, spec ?? undefined);
      } catch (err) {
        // A refused or failed send is recorded and returned, never thrown into the caller as a hang
        // (2026-12-13): a clinic with no Cloud API credentials, or credentials that do not own the
        // number, must leave a visible record naming the clinic instead of a generic console line.
        const name = err instanceof Error ? err.name : "Error";
        audit.run(req.clinic, key ?? req.recipient.slice(0, 100), req.path, current, `transport_refused:${name}`);
        return { ok: false as const, reason: `transport_refused:${name}` };
      }
      return { ok: true as const, target };
    },
  };
}
