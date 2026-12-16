/**
 * Shared pino logger factory (T004, plan §Project Structure).
 *
 * One logger shape across services. Level defaults to env LOG_LEVEL (info); output is
 * NDJSON on stdout (production) — dev tooling (pino-pretty) picks it up externally.
 * Never log secrets: callers redact before passing fields (Hard Rule #1).
 */
import { pino, type Level, type Logger } from "pino";

export function createLogger(opts: { level?: Level; name?: string } = {}): Logger {
  const level = opts.level ?? (process.env.LOG_LEVEL as Level | undefined) ?? "info";
  return pino({ level, name: opts.name, base: { service: opts.name } });
}