/**
 * Shared env loader (T002, plan §Project Structure) — zod-validated, one source of truth
 * for every service's configuration. Each service pulls only the keys it needs; required
 * keys are required per service, not globally. Never logs values (Hard Rule #1 — no
 * secrets in logs; JWT_SECRET / provider keys are optional here so tests never need them).
 */
import { z } from "zod";
/** Canonical internal service ports (US2, plan.md). */
export declare const SERVICE_PORTS: {
    readonly ENGINE: 3000;
    readonly GATEWAY: 3010;
    readonly SCHEDULER: 3030;
};
export declare const DEFAULT_GATEWAY_URL: string;
export declare const envSchema: z.ZodObject<{
    ENGINE_URL: z.ZodOptional<z.ZodString>;
    GATEWAY_URL: z.ZodOptional<z.ZodString>;
    PORT: z.ZodOptional<z.ZodCoercedNumber<unknown>>;
    DB_PATH: z.ZodOptional<z.ZodString>;
    DATA_DIR: z.ZodOptional<z.ZodString>;
    NODE_ENV: z.ZodDefault<z.ZodEnum<{
        development: "development";
        test: "test";
        production: "production";
    }>>;
    LOG_LEVEL: z.ZodDefault<z.ZodEnum<{
        error: "error";
        fatal: "fatal";
        warn: "warn";
        info: "info";
        debug: "debug";
        trace: "trace";
    }>>;
    JWT_SECRET: z.ZodOptional<z.ZodString>;
    META_APP_ID: z.ZodOptional<z.ZodString>;
    META_APP_SECRET: z.ZodOptional<z.ZodString>;
    META_WEBHOOK_VERIFY_TOKEN: z.ZodOptional<z.ZodString>;
    PAYMOB_API_KEY: z.ZodOptional<z.ZodString>;
    PAYMOB_INTEGRATION_ID: z.ZodOptional<z.ZodString>;
    STRIPE_SECRET_KEY: z.ZodOptional<z.ZodString>;
    STRIPE_WEBHOOK_SECRET: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type Env = z.infer<typeof envSchema>;
/** Raised when a required env key is missing or malformed — fail fast at boot. */
export declare class ConfigError extends Error {
    readonly issues: z.ZodIssue[];
    constructor(issues: z.ZodIssue[]);
}
/** Parse `env` (defaults to process.env) into a typed config, throwing ConfigError. */
export declare function loadConfig(env?: Record<string, string | undefined>): Env;
