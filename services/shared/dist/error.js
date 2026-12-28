export class SharedError extends Error {
    kind;
    httpStatus;
    /** Optional stable machine-readable code for API clients. */
    code;
    constructor(kind, message, opts = {}) {
        super(message);
        this.name = "SharedError";
        this.kind = kind;
        this.httpStatus = opts.httpStatus ?? statusFor(kind);
        this.code = opts.code;
    }
}
export function statusFor(kind) {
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
export function sanitizeErrorBody(err) {
    if (err instanceof SharedError) {
        return { error: { kind: err.kind, code: err.code, message: err.message } };
    }
    // Unknown errors get a generic message; the real cause is logged server-side.
    return { error: { kind: "INTERNAL", message: "internal error" } };
}
