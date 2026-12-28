/**
 * Engine — pino logger (T009)
 *
 * Structured JSON logs with context, per plan.md ("log with pino context").
 * Level driven by LOG_LEVEL env (default info); DEBUG enables request-level detail
 * in dev without changing code.
 */
import { pino } from "pino";
const level = process.env.LOG_LEVEL ?? "info";
export const logger = pino({
    level,
    // One service per container — no need for hostname/pid noise.
    base: {},
});
