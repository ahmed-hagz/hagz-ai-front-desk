import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/** Shared secret that authenticates service-to-service calls (engine <-> gateway). */
export function internalToken(): string {
  return (process.env.INTERNAL_API_TOKEN ?? "").trim();
}

/** Headers to attach to every outbound call to a sibling service. */
export function internalHeaders(): Record<string, string> {
  const token = internalToken();
  return token ? { "x-internal-token": token } : {};
}

/**
 * True when the caller presents the operator credential (the shared internal token). Used by the
 * clinic-creation routes, which are operator actions unless ALLOW_SELF_SERVE_SIGNUP is on.
 */
export function hasOperatorCredential(req: Request): boolean {
  const expected = internalToken();
  if (!expected) return false;
  const got = String(req.get("x-internal-token") ?? "");
  const a = Buffer.from(got, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Fail-closed guard for internal surfaces. When INTERNAL_API_TOKEN is unset the
 * route answers 503 instead of running unauthenticated: an operator who forgets
 * the variable gets a loud error, never an open endpoint.
 */
export function requireInternalToken(req: Request, res: Response, next: NextFunction): void {
  const expected = internalToken();
  if (!expected) {
    // Fail closed (security review M1). Loopback is not a trust boundary: behind the documented
    // nginx proxy every request arrives from 127.0.0.1, so the old loopback fallback published
    // /internal/* to the internet whenever the token was unset. A local dev run keeps working
    // only when NODE_ENV is explicitly not production.
    const addr = req.socket.remoteAddress ?? "";
    const isLoopback = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
    if (process.env.NODE_ENV !== "production" && isLoopback) return next();
    res.status(503).json({ error: "internal API disabled: INTERNAL_API_TOKEN is not configured" });
    return;
  }
  const got = String(req.get("x-internal-token") ?? "");
  const a = Buffer.from(got, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
}
