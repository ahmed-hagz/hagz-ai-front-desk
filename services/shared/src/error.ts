/**
 * Shared typed errors + sanitized error bodies (T003, plan §Project Structure).
 *
 * New services (api, billing, worker) return errors through `sanitizeErrorBody`, which
 * NEVER leaks a raw stack or message to an HTTP client (AGENTS.md Hard Rule #12 pattern).
 * The engine keeps its own richer `AppError`/`EscalateError` for the conversation flow —
 * this module is the generic surface for the new HTTP services.
 */
export type SharedErrorKind =
  | "INVALID_INPUT"
  | "CONFLICT"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "UPSTREAM"
  | "INTERNAL";

export class SharedError extends Error {
  readonly kind: SharedErrorKind;
  readonly httpStatus: number;
  /** Optional stable machine-readable code for API clients. */
  readonly code?: string;

  constructor(kind: SharedErrorKind, message: string, opts: { httpStatus?: number; code?: string } = {}) {
    super(message);
    this.name = "SharedError";
    this.kind = kind;
    this.httpStatus = opts.httpStatus ?? statusFor(kind);
    this.code = opts.code;
  }
}

export function statusFor(kind: SharedErrorKind): number {
  switch (kind) {
    case "INVALID_INPUT":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "RATE_LIMITED":
      return 429;
    case "UPSTREAM":
      return 502;
    case "INTERNAL":
      return 500;
  }
}

/**
 * Build a safe error body for an HTTP response. Only the kind + stable code + message
 * are exposed — never `err.stack` or the raw underlying message (Hard Rule #12).
 */
export function sanitizeErrorBody(err: unknown): {
  error: { kind: SharedErrorKind; code?: string; message: string };
} {
  if (err instanceof SharedError) {
    return { error: { kind: err.kind, code: err.code, message: err.message } };
  }
  // Unknown errors get a generic message; the real cause is logged server-side.
  return { error: { kind: "INTERNAL", message: "internal error" } };
}
