/**
 * Shared pino logger factory (T004, plan §Project Structure).
 *
 * One logger shape across services. Level defaults to env LOG_LEVEL (info); output is
 * NDJSON on stdout (production) — dev tooling (pino-pretty) picks it up externally.
 * Never log secrets: callers redact before passing fields (Hard Rule #1).
 */
import { pino } from "pino";
export function createLogger(opts = {}) {
    const level = opts.level ?? process.env.LOG_LEVEL ?? "info";
    return pino({ level, name: opts.name, base: { service: opts.name } });
}
