/**
 * Tenant guard (T010, constitution IX FR-004) — the fail-closed data-layer backstop.
 */
export class TenantGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantGuardError";
  }
}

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
const DML_RE = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i;

export function requiresClinicId(sql: string): void {
  if (DML_RE.test(sql) && TENANT_TABLE_RE.test(sql) && !CLINIC_ID_RE.test(sql)) {
    throw new TenantGuardError(
      `tenant-scoped query is missing its clinic_id condition (FR-004): ${sql.slice(0, 160)}`,
    );
  }
}

export function assertTenantBackedRow(table: TenantTable, row: Record<string, unknown>): void {
  const clinicId = (row as { clinic_id?: unknown }).clinic_id;
  if (clinicId === undefined || clinicId === null || clinicId === "") {
    throw new TenantGuardError(
      `refusing to write ${table} row without a clinic_id (constitution IX)`,
    );
  }
}
