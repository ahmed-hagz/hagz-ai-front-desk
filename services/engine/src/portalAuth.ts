import { hasOperatorCredential } from "./internalAuth.js";
import { getUserById } from "./db/user.js";
/**
 * Cryptographic HMAC-SHA256 session token and tenant-scoped auth middleware
 * for the Hagz clinic admin portal (US3, constitution IX).
 */
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import type { Request, Response, NextFunction } from "express";

export interface PortalTokenPayload {
  userId: number;
  clinicId: number;
  email: string;
  role: "owner" | "receptionist" | "platform_admin";
  exp: number; // Unix timestamp in seconds
  iat?: number;
  /**
   * Random per-token nonce (review round 3, item 1). Without it two logins in the same wall-clock
   * second sign byte-identical tokens, so a re-login right after a logout handed back the token that
   * had just been revoked. Tokens minted before this change carry no jti and still verify.
   */
  jti?: string;
}

declare global {
  namespace Express {
    interface Request {
      portalUser?: PortalTokenPayload;
    }
  }
}

let cachedDevSecret: string | null = null;

/**
 * Resolve HMAC signing secret.
 * Fail-fast in production if missing or shorter than 32 characters.
 */
export function resolveSecret(): string {
  const envSecret = process.env.PORTAL_SESSION_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (envSecret) {
    if (envSecret.length < 32) {
      throw new Error("[SECURITY] PORTAL_SESSION_SECRET must be at least 32 characters long");
    }
    return envSecret;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("[SECURITY] Fatal: PORTAL_SESSION_SECRET (or JWT_SECRET) is mandatory in production");
  }

  if (!cachedDevSecret) {
    cachedDevSecret = randomBytes(32).toString("hex");
    console.warn(
      "[SECURITY WARNING] No PORTAL_SESSION_SECRET set — using ephemeral development secret. " +
        "Set PORTAL_SESSION_SECRET (>= 32 chars) in .env for persistent production sessions."
    );
  }
  return cachedDevSecret;
}

/**
 * Safe version of resolveSecret that returns string or null instead of throwing.
 * Used for boot checks and graceful handling.
 */
export function resolveSecretSafe(): string | null {
  try {
    return resolveSecret();
  } catch {
    return null;
  }
}


/** Convert Buffer to Base64URL string */
function toBase64Url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Parse Base64URL string to Buffer */
function fromBase64Url(str: string): Buffer {
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  return Buffer.from(base64, "base64");
}

/** Compute HMAC-SHA256 signature */
function computeHmac(data: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

/**
 * Sign a session token with HMAC-SHA256.
 * Format: `<payload_base64url>.<signature_base64url>`
 */
export function signPortalToken(
  payload: Omit<PortalTokenPayload, "exp" | "iat">,
  ttlSeconds = 3600
): string {
  const secret = resolveSecret();
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: PortalTokenPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds,
    jti: randomBytes(12).toString("hex"),
  };

  const payloadJson = JSON.stringify(fullPayload);
  const payloadEncoded = toBase64Url(Buffer.from(payloadJson, "utf8"));
  const signature = computeHmac(payloadEncoded, secret);
  const signatureEncoded = toBase64Url(signature);

  return `${payloadEncoded}.${signatureEncoded}`;
}

/**
 * Verify a session token.
 * Validates HMAC signature with constant-time equality check and checks expiration.
 */
/**
 * Revoked sessions (review N3). A signed token cannot be unsigned, so logout records the token's
 * signature until the token would have expired anyway. One engine process, one map; a restart
 * clears it, which is the same window a restart already gives every session.
 */
const revokedTokens = new Map<string, number>();

/**
 * The key a revocation is recorded under: the token's own random nonce when it has one, so two
 * tokens minted in the same second are still told apart, and its signature otherwise.
 */
function revocationKey(token: string, payload: PortalTokenPayload | null): string {
  return payload?.jti ? `jti:${payload.jti}` : `sig:${token.split(".").pop() ?? token}`;
}

/** Revoke one token until its own expiry. Safe to call with a token that is already invalid. */
export function revokePortalToken(token: string): void {
  const payload = verifyPortalToken(token);
  const expMs = payload ? payload.exp * 1000 : Date.now() + 60 * 60 * 1000;
  revokedTokens.set(revocationKey(token, payload), expMs);
  const now = Date.now();
  for (const [key, exp] of revokedTokens) {
    if (exp <= now) revokedTokens.delete(key);
  }
}

/** True when this exact token was revoked by a logout. */
export function isTokenRevoked(token: string): boolean {
  const payload = verifyPortalToken(token);
  const key = revocationKey(token, payload);
  const exp = revokedTokens.get(key);
  if (exp == null) return false;
  if (exp <= Date.now()) {
    revokedTokens.delete(key);
    return false;
  }
  return true;
}

export function verifyPortalToken(token: string): PortalTokenPayload | null {
  if (!token || typeof token !== "string") return null;

  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;

  const [payloadEncoded, signatureEncoded] = parts;
  if (!payloadEncoded || !signatureEncoded) return null;

  try {
    const secret = resolveSecret();
    const expectedSignature = computeHmac(payloadEncoded, secret);
    const providedSignature = fromBase64Url(signatureEncoded);

    if (expectedSignature.length !== providedSignature.length) return null;
    if (!timingSafeEqual(expectedSignature, providedSignature)) return null;

    const payloadJson = fromBase64Url(payloadEncoded).toString("utf8");
    const payload = JSON.parse(payloadJson) as PortalTokenPayload;

    if (!payload.userId || !payload.clinicId || !payload.exp) return null;

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp <= now) {
      return null; // Expired
    }

    return payload;
  } catch {
    return null;
  }
}

/** Helper to extract token from request (header, cookie, or query param) */
export function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }

  // Cookie extraction
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    const match = cookieHeader.match(/(?:^|;\s*)portal_token=([^;]+)/);
    if (match && match[1]) {
      return decodeURIComponent(match[1].trim());
    }
  }

  // No query-string fallback: a token in the URL ends up in browser history, access logs and
  // proxy logs, where it is a working session for whoever reads them. Header or cookie only.

  return null;
}

/**
 * The public surface. Everything not on this list needs a session or the operator credential.
 * Keeping it short and exact is the point: the previous version classified requests by prefix
 * against the raw path, and Express routes case-insensitively, so `/Api/Portal/Appointments`
 * skipped authentication and reached the handler (security review C1, 2026-12-09).
 */
const PUBLIC_PATHS = new Set([
  "/health",
  "/api/health",
  "/login",
  "/signup",
  "/portal/login",
  "/portal/signup",
  "/api/portal/auth/login",
  "/api/portal/auth/signup",
  "/api/portal/auth/register",
  "/qrcode.min.js",
  "/tailwind.min.js",
  "/api/portal/auth/logout",
  "/favicon.ico",
  "/favicon.svg",
  "/webhook",
]);

/**
 * Normalize a request path for classification only: lower case (Express matches routes
 * case-insensitively), one slash between segments, no trailing slash. A path that normalizes onto
 * a protected route is protected, whatever casing or extra slashes the client sent.
 */
export function normalizePathForAuth(raw: string): string {
  let path = (raw || "/").toLowerCase();
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape stays as it is; it cannot match a route either way.
  }
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path || "/";
}

/** Pages answer a redirect to /login; APIs, internal routes and .json endpoints answer JSON. */
function isPagePath(path: string): boolean {
  if (path.endsWith(".json")) return false;
  return !path.startsWith("/api") && !path.startsWith("/internal");
}

/**
 * Portal Authentication & Tenant Isolation Middleware (deny by default).
 *
 * 1. A short exact allowlist is public.
 * 2. The operator credential (the shared internal token) is a service identity and may call
 *    anything; the routes that need it check it again themselves.
 * 3. Everything else needs a valid session whose account still exists, is active and belongs to
 *    the token's clinic.
 * 4. A `clinic_id` in the query or body that is not the caller's own is refused.
 */
export function portalAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  const path = normalizePathForAuth(req.path);
  const deny = () => {
    if (isPagePath(path)) {
      res.redirect("/login");
      return;
    }
    res.status(401).json({ error: "مطلوب تسجيل الدخول (Missing session token)" });
  };

  if (PUBLIC_PATHS.has(path)) {
    return next();
  }

  if (hasOperatorCredential(req)) {
    return next();
  }

  const rawToken = extractToken(req);
  if (!rawToken) {
    deny();
    return;
  }

  // A logged-out token is dead even though its signature still verifies (review N3).
  const verified = verifyPortalToken(rawToken);
  const payload = verified && !isTokenRevoked(rawToken) ? verified : null;
  if (!payload) {
    // Clear a cookie that no longer works, so the browser stops sending it (review cosmetic).
    res.clearCookie("portal_token", { path: "/" });
    deny();
    return;
  }

  // A valid signature is not enough: the account must still exist, still be active, and still
  // belong to that clinic. Disabling a reception account has to end its session now, not when the
  // token happens to expire, and the role comes from the row so a demotion takes effect too.
  const account = getUserById(payload.userId);
  if (!account || !account.active || account.clinic_id !== payload.clinicId) {
    deny();
    return;
  }

  // Attach verified user to request
  req.portalUser = { ...payload, role: account.role };

  // Strict cross-tenant guard: a clinic_id that is not the caller's own is refused.
  const requestedClinicId =
    req.query.clinic_id !== undefined
      ? Number(req.query.clinic_id)
      : req.body && req.body.clinic_id !== undefined
        ? Number(req.body.clinic_id)
        : undefined;

  if (
    requestedClinicId !== undefined &&
    !Number.isNaN(requestedClinicId) &&
    requestedClinicId !== payload.clinicId &&
    payload.role !== "platform_admin"
  ) {
    if (isPagePath(path)) {
      res.redirect(`/portal?clinic_id=${payload.clinicId}`);
      return;
    }
    res.status(403).json({
      error: "غير مصرح بالوصول إلى بيانات عيادة أخرى (Forbidden: Cross-tenant access denied)",
    });
    return;
  }

  next();
}
