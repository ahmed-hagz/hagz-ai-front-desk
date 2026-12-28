/**
 * Shared pino logger factory (T004, plan §Project Structure).
 *
 * One logger shape across services. Level defaults to env LOG_LEVEL (info); output is
 * NDJSON on stdout (production) — dev tooling (pino-pretty) picks it up externally.
 * Never log secrets: callers redact before passing fields (Hard Rule #1).
 */
import { type Level, type Logger } from "pino";
export declare function createLogger(opts?: {
    level?: Level;
    name?: string;
}): Logger;
