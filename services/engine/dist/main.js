/**
 * AI Front Desk — Engine (conversation/booking engine)
 *
 * Phase 1 scaffold: loads the monorepo root `.env` and proves the entry boots.
 * Wired in later phases:
 *   - LLM provider client              (T008, llm.ts)
 *   - errors + logging              (T009)
 *   - thin SQLite db layer          (T007, db.ts)
 *   - HTTP server /internal/event   (T023, server.ts)
 *   - conversation state machine    (T022, conversation.ts)
 *   - booking logic                 (T021, booking.ts)
 *
 * ESM convention (NodeNext): relative imports must carry a `.js` suffix.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { createApp } from "./server.js";
import { getDbInstance } from "./db.js";
import { describeFirstRunClaim } from "./firstRun.js";
import { reconcileMissingReminders } from "./db/reminder.js";
import { checkClinicDoctorsAtBoot, checkClinicHoursAtBoot } from "./hoursHealth.js";
import { assertRunSettings, describeRunSettingsWarning, RunSettingsError } from "@ai-front-desk/contracts";
const here = path.dirname(fileURLToPath(import.meta.url));
// Root `.env` sits two levels up from services/engine/src (monorepo convention, T005).
config({ path: path.resolve(here, "../../../.env") });
const PORT = Number(process.env.ENGINE_PORT ?? "3000");
/**
 * What the engine listens on (2026-12-10).
 *
 * Loopback by default: the engine answers patient traffic only through the gateway, and every
 * operator route is reached through the reverse proxy on the same host. Binding 0.0.0.0 put the
 * whole portal — and the first-run signup — on the public interface of any VPS whose firewall was
 * not already closed. A deployment that needs the engine on another interface (a container
 * network, a private LAN) sets ENGINE_HOST explicitly; docker-compose sets 0.0.0.0 inside the
 * container, where the published port is host-loopback anyway.
 */
const HOST = (process.env.ENGINE_HOST ?? "").trim() || "127.0.0.1";
/**
 * The net under everything else (2026-12-10).
 *
 * A rejected promise that nothing awaited used to end the process on Node 22, and one bad
 * fire-and-forget call in a future change would do it again. A rejection is logged with its stack
 * and the service keeps serving: a single dropped promise is not a reason to stop answering every
 * clinic on the machine. An uncaught exception is different — the process state is unknown after
 * one — so it is logged in full and the process exits non-zero for the supervisor to restart,
 * rather than continuing in a state nobody can reason about.
 */
process.on("unhandledRejection", (reason) => {
    console.error("[engine] unhandled promise rejection — logged, still serving:", reason);
});
process.on("uncaughtException", (err) => {
    console.error("[engine] uncaught exception — exiting so the supervisor restarts a clean process:", err);
    process.exit(1);
});
function main() {
    // Refuse to boot on unsafe or missing run settings (2026-12-10). A missing shared secret or
    // a test allowlist left set on a clinic machine must be a loud failure here, not a service
    // that answers 503, drops every patient, or quietly behaves like a test rig.
    try {
        const report = assertRunSettings({ service: "engine" });
        for (const warning of report.warnings) {
            console.warn(`[engine] WARNING: ${describeRunSettingsWarning(warning)}`);
        }
    }
    catch (err) {
        if (err instanceof RunSettingsError) {
            console.error("[FATAL] refusing to start — run settings are not safe for a clinic:");
            for (const issue of err.report.errors)
                console.error(`  - ${issue.key} ${issue.problem}`);
            console.error("See OPERATIONS.md (section 1) for the required settings.");
            process.exit(1);
        }
        throw err;
    }
    // Production boot opens the database without creating a demo tenant. First-run signup or the
    // operator provisions the clinic; no WhatsApp event can establish a default tenant.
    getDbInstance();
    // A booking whose reminder insert never ran (a crash between the two writes) is reconciled here,
    // before the first message of the day (2026-12-11).
    try {
        const reconciled = reconcileMissingReminders();
        if (reconciled > 0) {
            console.log(`[engine] restored ${reconciled} missing reminder(s) for live appointments`);
        }
    }
    catch (err) {
        console.error("[engine] reminder reconciliation failed:", err);
    }
    // A window whose closing time is not after its opening time yields no slots at all, and a
    // row written straight into the DB never met the portal validator. Name it in the log
    // (2026-12-10) so a silent empty evening is visible to the operator instead of the patient.
    checkClinicHoursAtBoot();
    // A clinic with no doctors takes no bookings; the owner should hear it from the log, not from a
    // patient (2026-12-11).
    checkClinicDoctorsAtBoot();
    const app = createApp();
    // A fresh install with no account yet: say how the operator may claim it (2026-12-10).
    try {
        const users = getDbInstance().prepare('SELECT COUNT(*) AS n FROM "user"').get().n;
        if (users === 0) {
            const line = describeFirstRunClaim();
            if (line)
                console.log(line);
        }
    }
    catch (err) {
        console.error("[engine] could not check for an existing account:", err);
    }
    app.listen(PORT, HOST, () => {
        // A single line so a boot failure is visible in `docker compose logs`.
        console.log(`[engine] up — ENGINE_PORT=${PORT}, ENGINE_HOST=${HOST}, CLINIC_TZ=${process.env.CLINIC_TZ ?? "(unset)"}`);
    });
}
void main();
