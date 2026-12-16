/**
 * Shared DB row types + JSON-column serializers (T012, plan §Project Structure).
 *
 * The engine's db modules own the authoritative row shapes for operations; this module
 * holds the shapes the NEW services (api/billing/worker) must agree on, and the tiny
 * JSON (de)serializers every service reuses for the clinic JSON TEXT columns.
 */
export type ClinicStatus = "pending" | "active" | "suspended";

/** Row as stored in `clinic` (JSON columns still TEXT). */
export type ClinicRow = {
  id: number;
  name: string;
  address: string;
  phone: string;
  slug: string;
  status: ClinicStatus;
  plan: string | null;
  working_hours: string;
  slot_minutes: number;
  tz: string;
  reminder_leads: string;
  services: string;
  doctors: string;
  price_list: string;
};

/** Row as stored in a tenant table carrying the mandatory `clinic_id`. */
export type TenantRow = {
  clinic_id: number;
} & Record<string, unknown>;

/** Parse a JSON TEXT column defensively (never throw on a corrupt legacy row). */
export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Stringify a JSON TEXT column (undefined → JSON null, so NOT NULL defaults survive). */
export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}