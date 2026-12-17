/**
 * Shared env loader (T002, plan §Project Structure) — zod-validated, one source of truth
 * for every service's configuration. Each service pulls only the keys it needs; required
 * keys are required per service, not globally. Never logs values (Hard Rule #1 — no
 * secrets in logs; JWT_SECRET / provider keys are optional here so tests never need them).
 */
import { z } from "zod";

/** Canonical internal service ports (US2, plan.md). */
export const SERVICE_PORTS = {
  ENGINE: 3000,
  GATEWAY: 3010,
  SCHEDULER: 3030,
} as const;

export const DEFAULT_GATEWAY_URL = `http://gateway:${SERVICE_PORTS.GATEWAY}`;

export const envSchema = z.object({
  // Transport / service URLs
  ENGINE_URL: z.string().url().optional(),
  GATEWAY_URL: z.string().url().optional(),
  PORT: z.coerce.number().int().positive().optional(),

  // Storage + runtime
  DB_PATH: z.string().optional(),
  DATA_DIR: z.string().optional(),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),

  // Auth (US3)
  JWT_SECRET: z.string().min(16).optional(),

  // Meta Cloud API transport (Phase 2 gateway rewrite; embedded signup for US2)
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),

  // Billing (US4): Paymob primary, Stripe secondary
  PAYMOB_API_KEY: z.string().optional(),
  PAYMOB_INTEGRATION_ID: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

/** Raised when a required env key is missing or malformed — fail fast at boot. */
export class ConfigError extends Error {
  readonly issues: z.ZodIssue[];

  constructor(issues: z.ZodIssue[]) {
    super(
      `configuration error: ${issues
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join("; ")}`,
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Parse `env` (defaults to process.env) into a typed config, throwing ConfigError. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Env {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues);
  }
  return parsed.data;
}
