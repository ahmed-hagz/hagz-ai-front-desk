/**
 * Scheduler /health liveness probe (T047, research.md R10).
 *
 * The scheduler is a cron worker — its only HTTP need is the `/health` probe consumed by
 * the compose healthcheck and the quickstart smoke. node:http keeps the image free of a
 * web framework the worker would never otherwise use.
 */
import { createServer } from "node:http";
import { dispatchDueReminders } from "./reminders.js";
/** Start a tiny HTTP server exposing `GET /health` → `{ status: "ok" }` and `ALL /dispatch` on `port`. */
export function createHealthServer(port, host = (process.env.SCHEDULER_HOST ?? "").trim() || "127.0.0.1") {
    const server = createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
        }
        if (req.url?.startsWith("/dispatch")) {
            try {
                const result = await dispatchDueReminders();
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: true, result }));
            }
            catch (err) {
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: err?.message }));
            }
            return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
    });
    // Loopback by default (2026-12-10): /dispatch fires the reminder queue, so it is operator
    // surface, not something the internet should reach. A container sets SCHEDULER_HOST=0.0.0.0.
    server.listen(port, host);
    return server;
}
