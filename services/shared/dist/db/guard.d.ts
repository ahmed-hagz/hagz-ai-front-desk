/**
 * Tenant guard (T010, constitution IX FR-004) — the fail-closed data-layer backstop.
 *
 * Principle IX forbids relying on the UI layer: every tenant-scoped query and every write
 * of a tenant-owned row MUST carry `clinic_id`. This module is the one place that rule is
 * enforced, imported by every service that touches the DB (no duplicated guards — the
 * guard is a single shared module, plan §Project Structure).
 *
 * Two low-ceremony helpers:
 * - `requiresClinicId(sql)` — prefer calling at the top of each repository function whose
 *   SQL touches a tenant table. It throws when a tenant table is referenced but no
 *   `clinic_id` token appears (the classic "forgot to scope" bug), and is a no-op for
 *   non-tenant SQL (e.g. the `clinic` tenant-root row itself).
 * - `assertTenantBackedRow(table, row)` — call before INSERT/UPDATE of a tenant row
 *   built from untrusted input; throws when `clinic_id` is missing, empty, or null.
 *   (The DB NOT NULL + FK is the real guarantee; this gives a clear failure earlier.)
 *
 * Together they cover both sides of FR-004 — a repository guards its SQL shape with
 * `requiresClinicId`, stamps its row with `clinic_id` (from JWT/scope, never from the
 * client) and asserts it before writing with `assertTenantBackedRow`.
 */
export declare class TenantGuardError extends Error {
    constructor(message: string);
}
/** Every tenant-owned table (constitution IX list + the new substrate tables). */
export declare const TENANT_TABLES: readonly ["appointment", "audit_log", "conversation_state", "customer", "knowledge_base", "message", "media_file", "reminder", "subscription", "user", "vector_embedding", "job", "clinic_whatsapp_account"];
export type TenantTable = (typeof TENANT_TABLES)[number];
/**
 * Fail closed: throw when `sql` is a data statement (SELECT/INSERT/UPDATE/DELETE) that
 * references a tenant table but carries no `clinic_id` token. No-op for non-tenant SQL
 * (clinic root, health checks) and for structural/introspection statements.
 */
export declare function requiresClinicId(sql: string): void;
/**
 * Fail closed: throw when a tenant-backed row is being written without a usable
 * `clinic_id` (missing / null / empty). The DB NOT NULL + FK is the hard guarantee;
 * this surfaces the defect early with a readable error.
 */
export declare function assertTenantBackedRow(table: TenantTable, row: Record<string, unknown>): void;
