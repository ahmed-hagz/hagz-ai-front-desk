/**
 * AI Front Desk — Scheduler (reminders + retention + alerts)
 *
 * Entry point (T032). Boots the /health liveness surface and starts the node-cron
 * `* * * * *` reminder tick (US2, plan Step 7). The in-flight flag guarantees only one
 * dispatch pass runs at a time even if a tick's POSTs overrun the minute boundary; the
 * `status='pending'` guard in markReminderSent is the second layer against double-send.
 *
 * Later phases:
 *   - retention purge           (T049, retention.ts)
 *   - Telegram notify-admin    (T048, alerts.ts)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import cron from "node-cron";
import { createHealthServer } from "./health.js";
import { dispatchDueReminders } from "./reminders.js";
import { getDbInstance } from "./db.js";
import { purgeExpired } from "./retention.js";
import { assertRunSettings, describeRunSettingsWarning, RunSettingsError } from "@ai-front-desk/contracts";
const here = path.dirname(fileURLToPath(import.meta.url));
// Root `.env` sits two levels up from services/scheduler/src (monorepo convention, T005).
config({ path: path.resolve(here, "../../../.env") });
const PORT = Number(process.env.SCHEDULER_PORT ?? "3030");
/** One dispatch pass at a time — a slow tick must not overlap the next minute's. */
let tickInFlight = false;
async function remindersTick() {
    if (tickInFlight)
        return;
    tickInFlight = true;
    try {
        await dispatchDueReminders();
    }
    catch (err) {
        console.error("[scheduler] reminders: tick crashed", err);
    }
    finally {
        tickInFlight = false;
    }
}
/** One purge a day, at boot and then at 03:00, so a restart never skips it. */
async function retentionTick() {
    try {
        const result = purgeExpired(getDbInstance());
        console.log(`[scheduler] retention: removed ${result.conversations} conversations, ${result.media} media rows, ${result.vectors} vectors older than ${result.cutoff}`);
    }
    catch (err) {
        console.error("[scheduler] retention: purge failed", err);
    }
}
// The net under everything else (2026-12-10): a stray rejection (a cron tick that threw, a
// dispatch that rejected) is logged and the worker keeps running; an uncaught exception exits
// non-zero for the supervisor.
process.on("unhandledRejection", (reason) => {
    console.error("[scheduler] unhandled promise rejection — logged, still running:", reason);
});
process.on("uncaughtException", (err) => {
    console.error("[scheduler] uncaught exception — exiting so the supervisor restarts a clean process:", err);
    process.exit(1);
});
function main() {
    // Same boot gate as the engine and gateway (2026-12-10): no shared secret, or a test
    // allowlist left set, must stop the process instead of leaving reminders silently dead.
    try {
        const report = assertRunSettings({ service: "scheduler" });
        for (const warning of report.warnings) {
            console.warn(`[scheduler] WARNING: ${describeRunSettingsWarning(warning)}`);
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
    // Liveness surface for the compose healthcheck + quickstart smoke keeps the worker alive.
    createHealthServer(PORT);
    const testMode = process.env.WA_TEST_ALLOW_ONLY !== undefined;
    if (!testMode) {
        cron.schedule("* * * * *", () => { void remindersTick(); });
        cron.schedule("0 3 * * *", () => { void retentionTick(); });
        void retentionTick();
    }
    // Presence check only — never log the token/chat id itself.
    console.log(`[scheduler] up — SCHEDULER_PORT=${PORT}, reminders ${testMode ? "and retention paused in allowlisted test mode" : "tick armed"}, TELEGRAM=${process.env.ADMIN_TELEGRAM_CHAT_ID ? "set" : "(unset)"}`);
}
main();
