/**
 * The first-run claim, and who is allowed to make it (2026-12-10).
 *
 * A brand-new install has no account, so the first signup has to be allowed even with
 * `ALLOW_SELF_SERVE_SIGNUP=false` — otherwise a buyer has no way in. That exception is a
 * privilege: whoever reaches the route first becomes the clinic owner. On a VPS whose engine
 * port was reachable, that stranger was not necessarily the operator.
 *
 * So the first claim needs something only the operator has: the request comes from the machine
 * itself (loopback), or it carries the claim code this module writes next to the database at
 * first boot. The code is in `first-run-claim.txt` (mode 0600, same volume as the database) and
 * is printed once in the boot log.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dbFilePath } from "./db.js";

/** Where the claim code lives: beside the database, on the same persistent volume. */
export function firstRunClaimFile(): string {
  return path.join(path.dirname(dbFilePath()), "first-run-claim.txt");
}

/**
 * The claim code, created on first use.
 *
 * Read from the file when it is already there so a restart does not invalidate the code an
 * operator just copied out of the log.
 */
export function firstRunClaimCode(): string {
  const file = firstRunClaimFile();
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // not created yet
  }
  const code = randomBytes(24).toString("hex");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${code}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(`[engine] could not write the first-run claim code to ${file}:`, err);
  }
  return code;
}

/** Is this request from the machine the service runs on? */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  const a = String(address ?? "");
  return a === "::1" || a === "::ffff:127.0.0.1" || a.startsWith("127.");
}

/**
 * May this request claim the fresh install?
 *
 * Loopback (the operator on the host, or an SSH port-forward) or the claim code from the log.
 * Nothing else: a request from the network without the code is refused.
 */
export function operatorMayClaimFirstRun(req: {
  socket?: { remoteAddress?: string | null };
  headers?: Record<string, unknown>;
}): boolean {
  if (isLoopbackAddress(req.socket?.remoteAddress)) return true;
  const given = String(req.headers?.["x-first-run-token"] ?? "").trim();
  if (!given) return false;
  const expected = firstRunClaimCode();
  if (given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  } catch {
    return false;
  }
}

/** The line to print at boot when the install still has no account. */
export function describeFirstRunClaim(): string | null {
  try {
    const code = firstRunClaimCode();
    return `[engine] first run — no account yet. Create the clinic owner from this machine, or send the signup with the header x-first-run-token: ${code} (also in ${firstRunClaimFile()})`;
  } catch {
    return null;
  }
}
