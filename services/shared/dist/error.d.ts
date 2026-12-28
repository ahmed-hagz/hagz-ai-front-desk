/**
 * Shared typed errors + sanitized error bodies (T003, plan §Project Structure).
 *
 * New services (api, billing, worker) return errors through `sanitizeErrorBody`, which
 * NEVER leaks a raw stack or message to an HTTP client (AGENTS.md Hard Rule #12 pattern).
 * The engine keeps its own richer `AppError`/`EscalateError` for the conversation flow —
 * this module is the generic surface for the new HTTP services.
 */
export type SharedErrorKind = "INVALID_INPUT" | "CONFLICT" | "NOT_FOUND" | "UNAUTHORIZED" | "FORBIDDEN" | "RATE_LIMITED" | "UPSTREAM" | "INTERNAL";
export declare class SharedError extends Error {
    readonly kind: SharedErrorKind;
    readonly httpStatus: number;
    /** Optional stable machine-readable code for API clients. */
    readonly code?: string;
    constructor(kind: SharedErrorKind, message: string, opts?: {
        httpStatus?: number;
        code?: string;
    });
}
export declare function statusFor(kind: SharedErrorKind): number;
/**
 * Build a safe error body for an HTTP response. Only the kind + stable code + message
 * are exposed — never `err.stack` or the raw underlying message (Hard Rule #12).
 */
export declare function sanitizeErrorBody(err: unknown): {
    error: {
        kind: SharedErrorKind;
        code?: string;
        message: string;
    };
};
