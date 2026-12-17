/**
 * Media authorization + presigned URLs (T027/T028, US1, FR-005).
 *
 * Files live under `/clinics/{clinic_id}/…`, and a presigned URL is issued ONLY after a
 * per-clinic authorization check: the requesting clinic must own the object (the key's
 * `/clinics/{id}/` prefix must match the caller's clinic_id). A URL for clinic A's object
 * requested by clinic B is refused with `MediaAuthorizationError`. Every issued URL is
 * time-limited: it embeds an expiry and verifies against `now`.
 *
 * This module is pure (no DB) so the isolation suite runs anywhere. The signing key comes
 * from `MEDIA_SIGNING_KEY` (deployed value injected via env); the dev default exists only
 * so the throwaway-container suites stay self-contained.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export class MediaAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaAuthorizationError";
  }
}

/**
 * Resolve the media HMAC signing key with strict security constraints:
 * - Production: MEDIA_SIGNING_KEY is strictly mandatory; throws if missing or < 32 chars.
 * - Development/Test: Generates a cryptographically secure ephemeral 256-bit key if missing,
 *   with an explicit warning.
 */
function resolveSigningKey(): string {
  const envKey = process.env.MEDIA_SIGNING_KEY?.trim();
  const isProd = process.env.NODE_ENV === "production";

  if (envKey) {
    if (envKey.length < 32) {
      throw new Error(
        `[SECURITY] MEDIA_SIGNING_KEY must be at least 32 characters long (provided length: ${envKey.length}). Generate a secure key using: openssl rand -hex 32`
      );
    }
    return envKey;
  }

  if (isProd) {
    throw new Error(
      "[SECURITY] Fatal: MEDIA_SIGNING_KEY is mandatory in production mode (NODE_ENV=production). Refusing to start without a secure signing key."
    );
  }

  // Development/Test fallback: generate an ephemeral random key in memory
  const ephemeralKey = randomBytes(32).toString("hex");
  console.warn(
    "[SECURITY WARNING] MEDIA_SIGNING_KEY is not set. Generated an ephemeral in-memory signing key for non-production session."
  );
  return ephemeralKey;
}

let _cachedKey: string | null = null;
function getSigningKey(): string {
  if (!_cachedKey) {
    _cachedKey = resolveSigningKey();
  }
  return _cachedKey;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000; // 15 minutes

export interface IssueOptions {
  /** URL lifetime in ms (default 15 min). */
  ttlMs?: number;
  /** Clock override for deterministic tests. */
  now?: Date;
}

export interface VerifyOptions {
  /** Clock override for deterministic tests. */
  now?: Date;
}

function sign(payload: string): string {
  return createHmac("sha256", getSigningKey()).update(payload).digest("hex");
}

/** FR-005 authorization gate: the requesting clinic must own the object's prefix. */
function assertOwnership(clinicId: number, objectKey: string): void {
  const expectedPrefix = `/clinics/${clinicId}/`;
  if (!objectKey.startsWith(expectedPrefix)) {
    throw new MediaAuthorizationError(
      `clinic ${clinicId} is not authorized for an object outside its prefix (FR-005): ${objectKey}`,
    );
  }
}

/**
 * Mint a time-limited presigned URL for a clinic-owned object. Throws
 * `MediaAuthorizationError` when `objectKey` lies outside the clinic's prefix.
 */
export function issuePresignedUrl(
  clinicId: number,
  objectKey: string,
  opts: IssueOptions = {},
): string {
  assertOwnership(clinicId, objectKey);
  const expiresAtMs = (opts.now ?? new Date()).getTime() + (opts.ttlMs ?? DEFAULT_TTL_MS);
  const e = expiresAtMs.toString();
  const s = sign(`${objectKey}:${e}`);
  return `https://media.internal${objectKey}?e=${e}&s=${s}`;
}

/**
 * Verify a presigned URL: signature must match and the expiry must not have passed
 * (`now` overridable for tests). Returns false for malformed/expired/tampered URLs.
 */
export function verifyPresignedUrl(url: string, opts: VerifyOptions = {}): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const e = parsed.searchParams.get("e");
  const s = parsed.searchParams.get("s");
  if (!e || !s) return false;

  const objectKey = parsed.pathname;
  const expected = Buffer.from(sign(`${objectKey}:${e}`));
  const actual = Buffer.from(s);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;

  const expiresAtMs = Number(e);
  if (!Number.isFinite(expiresAtMs)) return false;
  return (opts.now ?? new Date()).getTime() <= expiresAtMs;
}
