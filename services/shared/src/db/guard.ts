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
export class TenantGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantGuardError";
  }
}

/** Every tenant-owned table (constitution IX list + the new substrate tables). */
export const TENANT_TABLES = [
  "appointment",
  "audit_log",
  "conversation_state",
  "customer",
  "knowledge_base",
  "message",
  "media_file",
  "reminder",
  "subscription",
  "user",
  "vector_embedding",
  "job",
  "clinic_whatsapp_account",
] as const;

export type TenantTable = (typeof TENANT_TABLES)[number];

const TENANT_TABLE_RE = new RegExp(`\\b(?:${TENANT_TABLES.join("|")})\\b`, "i");
const CLINIC_ID_RE = /\bclinic_id\b/i;

/**
 * Only data-plane statements are guarded. Introspection (PRAGMA), schema maintenance
 * (ALTER/CREATE/DROP) and index work (CREATE INDEX) legitimately name tenant tables
 * without a clinic_id token — the guard must not fire on them. DDL correctness is
 * covered by schema review + migration tests, not this runtime check.
 */
const DML_RE = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i;

/**
 * Fail closed: throw when `sql` is a data statement (SELECT/INSERT/UPDATE/DELETE) that
 * references a tenant table but carries no `clinic_id` token. No-op for non-tenant SQL
 * (clinic root, health checks) and for structural/introspection statements.
 */
export function requiresClinicId(sql: string): void {
  if (DML_RE.test(sql) && TENANT_TABLE_RE.test(sql) && !CLINIC_ID_RE.test(sql)) {
    throw new TenantGuardError(
      `tenant-scoped query is missing its clinic_id condition (FR-004): ${sql.slice(0, 160)}`,
    );
  }
}

/**
 * Fail closed: throw when a tenant-backed row is being written without a usable
 * `clinic_id` (missing / null / empty). The DB NOT NULL + FK is the hard guarantee;
 * this surfaces the defect early with a readable error.
 */
export function assertTenantBackedRow(table: TenantTable, row: Record<string, unknown>): void {
  const clinicId = (row as { clinic_id?: unknown }).clinic_id;
  if (clinicId === undefined || clinicId === null || clinicId === "") {
    throw new TenantGuardError(
      `refusing to write ${table} row without a clinic_id (constitution IX)`,
    );
  }
}