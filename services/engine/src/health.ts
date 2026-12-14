/**
 * Engine /health liveness probe (T047, research.md R10).
 *
 * Answers the compose healthcheck and the quickstart smoke with `{ status: "ok" }` and
 * nothing else. Readiness detail (DB reachable, LLM provider up) is deferred to the
 * hardening pass (T051/T052) — here liveness is deliberately a process check.
 */
import type { RequestHandler } from "express";

export const healthHandler: RequestHandler = (_req, res) => {
  res.json({ status: "ok" });
};
