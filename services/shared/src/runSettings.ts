/**
 * Run settings vs test settings (2026-12-10, launch plan item 5).
 *
 * The engine, gateway and scheduler all boot from environment variables. Several of those
 * variables exist only to make a controlled test run possible: the WhatsApp sender
 * allowlist (`WA_TEST_ALLOW_ONLY` / `WA_TEST_VERIFIED_LID`). If one of them is left set on a
 * clinic's machine, the product silently behaves like a test rig: every patient except one
 * number is dropped, and nobody notices until a patient complains.
 *
 * This module is called from each service's entry point, never at import time, so unit tests
 * can build apps with whatever environment they need. It answers two questions:
 *   • is this process allowed to run with these settings at all (errors → refuse to start)?
 *   • is it running in a mode an operator must know about (warnings → printed loudly)?
 */

/** How a single setting was judged. */
export interface RunSettingsIssue {
  key: string;
  problem: string;
}

export interface RunSettingsReport {
  /** Refuse to start: the process would run with unsafe or missing settings. */
  errors: RunSettingsIssue[];
  /** Allowed to start, but the operator must see this. */
  warnings: RunSettingsIssue[];
  /** True when `WA_TEST_ALLOW_ONLY` is set: inbound is limited to one sender. */
  testMode: boolean;
}

export interface RunSettingsOptions {
  service: "engine" | "gateway" | "scheduler";
  env?: Record<string, string | undefined>;
}

/** Values that look like a secret but are not one. Compared case-insensitively, trimmed. */
const PLACEHOLDER_TOKENS = new Set([
  "secret",
  "changeme",
  "change-me",
  "change_me",
  "password",
  "token",
  "internal",
  "test",
  "test-internal-token",
  "scheduler-gateway-secret",
  "your-token-here",
  "todo",
  "x",
  "xxx",
]);

const MIN_INTERNAL_TOKEN_LENGTH = 16;

function value(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

/** A secret is usable when it is long enough and is not one of the obvious placeholders. */
function secretProblem(secret: string, minLength: number): string | null {
  if (!secret) return "is not set";
  if (secret.length < minLength) return `is shorter than ${minLength} characters`;
  if (PLACEHOLDER_TOKENS.has(secret.toLowerCase())) return "is a placeholder, not a secret";
  // A single repeated character is a placeholder too (e.g. "aaaaaaaaaaaaaaaa").
  if (new Set(secret).size <= 2) return "is a repeated character, not a secret";
  return null;
}

/**
 * Judge the run settings for one service. Pure: reads only the environment it is given, so
 * the tests can pin every rule without touching the real process environment.
 */
export function checkRunSettings(opts: RunSettingsOptions): RunSettingsReport {
  const env = opts.env ?? process.env;
  const errors: RunSettingsIssue[] = [];
  const warnings: RunSettingsIssue[] = [];
  // NODE_ENV is compared case-insensitively and "prod" is accepted: an operator writing
  // Production in a compose file, a systemd unit or a shell export must not fall out of the
  // production rules, which would drop the secret requirements and turn the test allowlist
  // into a warning. An unrecognised value is refused rather than guessed at.
  const rawNodeEnv = value(env, "NODE_ENV");
  const nodeEnv = rawNodeEnv.toLowerCase();
  const production = nodeEnv === "production" || nodeEnv === "prod";
  if (nodeEnv && !["development", "dev", "test", "production", "prod"].includes(nodeEnv)) {
    errors.push({
      key: "NODE_ENV",
      problem: `is "${rawNodeEnv}", which is not one of development, test or production; set it to production for a clinic`,
    });
  }

  // ── The shared secret every internal surface depends on ──────────────────────
  // Unset used to mean "internal endpoints answer 503", which reads as a working install
  // until the first reminder or the first inbound message. Refuse to boot instead.
  const internalProblem = secretProblem(value(env, "INTERNAL_API_TOKEN"), MIN_INTERNAL_TOKEN_LENGTH);
  if (internalProblem) {
    errors.push({
      key: "INTERNAL_API_TOKEN",
      problem: `${internalProblem} (generate one with: openssl rand -hex 32)`,
    });
  }

  // ── Test-mode containment must never be on in production ────────────────────
  const allowlist = value(env, "WA_TEST_ALLOW_ONLY");
  const verifiedLid = value(env, "WA_TEST_VERIFIED_LID");
  if (allowlist) {
    if (production) {
      errors.push({
        key: "WA_TEST_ALLOW_ONLY",
        problem:
          "is set with NODE_ENV=production; the test allowlist drops every patient except one number. Unset it to serve real patients",
      });
    } else {
      warnings.push({
        key: "WA_TEST_ALLOW_ONLY",
        problem: `TEST MODE: inbound and outbound are limited to one allowlisted sender (…${allowlist.slice(-3)}). Every other patient is dropped. Never use these settings for a clinic`,
      });
    }
  }
  if (verifiedLid && !allowlist) {
    warnings.push({
      key: "WA_TEST_VERIFIED_LID",
      problem: "is set without WA_TEST_ALLOW_ONLY and has no effect",
    });
  }

  // ── Per-service settings ────────────────────────────────────────────────────
  if (opts.service === "engine") {
    const portalProblem = secretProblem(value(env, "PORTAL_SESSION_SECRET"), 32);
    if (portalProblem) {
      const issue = {
        key: "PORTAL_SESSION_SECRET",
        problem: `${portalProblem} (generate one with: openssl rand -hex 32)`,
      };
      // Portal sessions are a production concern; a local dev boot may leave it empty.
      if (production) errors.push(issue);
      else warnings.push({ ...issue, problem: `${issue.problem}; portal sign-in stays unavailable until it is set` });
    }
    const mediaProblem = secretProblem(value(env, "MEDIA_SIGNING_KEY"), 32);
    if (mediaProblem && production) {
      errors.push({
        key: "MEDIA_SIGNING_KEY",
        problem: `${mediaProblem} (generate one with: openssl rand -hex 32)`,
      });
    }
    if (!value(env, "LLM_API_KEY")) {
      const issue = { key: "LLM_API_KEY", problem: "is not set; the engine cannot answer a patient without a model provider" };
      if (production) errors.push(issue);
      else warnings.push(issue);
    }
  }

  if (opts.service === "scheduler") {
    if (!value(env, "GATEWAY_URL")) {
      warnings.push({
        key: "GATEWAY_URL",
        problem: "is not set; reminder dispatch stays idle, so no patient gets a reminder",
      });
    }
  }

  if (opts.service === "gateway") {
    // Which clinic this WhatsApp session serves (2026-12-11). A gateway that leaves it unset used
    // to stamp every message with clinic 1, so a second gateway in a multi-clinic install silently
    // answered with the first clinic's doctors and hours, and the engine saw a perfectly valid id
    // and had nothing to refuse. The default is what hid the mistake, so there is no default.
    const clinicId = value(env, "GATEWAY_CLINIC_ID");
    if (!clinicId) {
      errors.push({
        key: "GATEWAY_CLINIC_ID",
        problem:
          "is not set; it says which clinic this WhatsApp session serves. Set it to the clinic id from the portal (Settings shows it), or this gateway would answer with the first clinic's doctors and hours",
      });
    } else if (!/^[1-9]\d*$/.test(clinicId)) {
      errors.push({
        key: "GATEWAY_CLINIC_ID",
        problem: `must be a positive clinic id, got "${clinicId}"`,
      });
    }
    const transport = value(env, "WHATSAPP_TRANSPORT").toLowerCase();
    if (transport === "cloud") {
      for (const key of ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_WEBHOOK_VERIFY_TOKEN"]) {
        if (!value(env, key)) {
          errors.push({ key, problem: "is required when WHATSAPP_TRANSPORT=cloud" });
        }
      }
    }
  }

  return { errors, warnings, testMode: Boolean(allowlist) };
}

/** Raised by `assertRunSettings`; carries the full report so a caller can log it. */
export class RunSettingsError extends Error {
  readonly report: RunSettingsReport;

  constructor(report: RunSettingsReport) {
    super(`unsafe run settings: ${report.errors.map((e) => `${e.key} ${e.problem}`).join("; ")}`);
    this.name = "RunSettingsError";
    this.report = report;
  }
}

/**
 * Throw when the settings are unsafe. The message is written for the person starting the
 * service: what is wrong, and the one command that fixes it.
 */
export function assertRunSettings(opts: RunSettingsOptions): RunSettingsReport {
  const report = checkRunSettings(opts);
  if (report.errors.length > 0) throw new RunSettingsError(report);
  return report;
}

/** One-line summary of a warning, for a boot log. Never includes a secret value. */
export function describeRunSettingsWarning(warning: RunSettingsIssue): string {
  return `${warning.key} ${warning.problem}`;
}
