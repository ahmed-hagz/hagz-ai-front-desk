/**
 * ClinicWhatsAppAccount db module (T014, constitution IX FR-003) — the SOLE inbound
 * resolver.
 *
 * A WABA / Meta Phone Number ID or the receiving `to_number` maps to exactly one clinic.
 * `from_number` (the patient's number) must NEVER select a clinic — it is not even
 * present in this table. `phone_number_id` and `to_number` are UNIQUE platform-wide, so
 * a number can never serve two clinics (FR-010: duplicate link → 409 at the API layer).
 */
import { getDbInstance, withImmediateTransaction } from "../db.js";
import { AppError } from "../errors.js";
import { getClinicById, type Clinic } from "./clinic.js";

export type WaAccountStatus = "active" | "revoked";

export interface ClinicWhatsAppAccount {
  id: number;
  clinic_id: number;
  waba_account_id: string;
  phone_number_id: string;
  to_number: string;
  status: WaAccountStatus;
  created_at: string;
}

export interface WaAccountLinkInput {
  clinic_id: number;
  waba_account_id?: string;
  phone_number_id: string;
  to_number: string;
  status?: WaAccountStatus;
}

/** Raised when linking a number that is already mapped to a clinic (FR-010 → 409). */
export class NumberConflictError extends AppError {
  constructor(message: string) {
    super("NUMBER_CONFLICT", message);
    this.name = "NumberConflictError";
  }
}

function toAccount(row: ClinicWhatsAppAccount): ClinicWhatsAppAccount {
  return { ...row };
}

/**
 * Link a WhatsApp business number to a clinic.
 *
 * - An ACTIVE `phone_number_id`/`to_number` mapped to ANY clinic blocks the link
 *   (FR-010 no partial state / one number → one clinic) — check + insert inside
 *   `BEGIN IMMEDIATE` so a concurrent double-link cannot pass both checks.
 * - A REVOKED number is released: re-linking it re-activates that same row (even for
 *   a different clinic) instead of INSERTing — otherwise the UNIQUE constraint on both
 *   fields would keep a revoked number dead forever, which the clinic-whatsapp-account
 *   suite pins (fresh re-link allowed).
 */
export function linkWhatsAppAccount(input: WaAccountLinkInput): ClinicWhatsAppAccount {
  const db = getDbInstance();
  return withImmediateTransaction(() => {
    const activeDup = db
      .prepare(
        `SELECT id FROM clinic_whatsapp_account
         WHERE status = 'active' AND (phone_number_id = ? OR to_number = ?)`,
      )
      .get(input.phone_number_id, input.to_number);
    if (activeDup) {
      throw new NumberConflictError(
        `phone_number_id '${input.phone_number_id}' or to_number '${input.to_number}' is already linked to another clinic`,
      );
    }
    const revoked = db
      .prepare(
        `SELECT id FROM clinic_whatsapp_account
         WHERE status = 'revoked' AND (phone_number_id = ? OR to_number = ?)`,
      )
      .get(input.phone_number_id, input.to_number) as { id: number } | undefined;
    if (revoked) {
      db.prepare(
        `UPDATE clinic_whatsapp_account
         SET clinic_id = @clinic_id, waba_account_id = @waba_account_id,
             phone_number_id = @phone_number_id, to_number = @to_number,
             status = 'active'
         WHERE id = @id`,
      ).run({
        clinic_id: input.clinic_id,
        waba_account_id: input.waba_account_id ?? "",
        phone_number_id: input.phone_number_id,
        to_number: input.to_number,
        id: revoked.id,
      });
      const row = db
        .prepare("SELECT * FROM clinic_whatsapp_account WHERE id = ?")
        .get(revoked.id) as ClinicWhatsAppAccount;
      return toAccount(row);
    }
    const info = db
      .prepare(
        `INSERT INTO clinic_whatsapp_account (clinic_id, waba_account_id, phone_number_id, to_number, status)
         VALUES (@clinic_id, @waba_account_id, @phone_number_id, @to_number, @status)`,
      )
      .run({
        clinic_id: input.clinic_id,
        waba_account_id: input.waba_account_id ?? "",
        phone_number_id: input.phone_number_id,
        to_number: input.to_number,
        status: input.status ?? "active",
      });
    const row = db
      .prepare("SELECT * FROM clinic_whatsapp_account WHERE id = ?")
      .get(Number(info.lastInsertRowid)) as ClinicWhatsAppAccount;
    return toAccount(row);
  });
}

/** All numbers currently mapped to a clinic. */
export function listWhatsAppAccounts(clinicId: number): ClinicWhatsAppAccount[] {
  const rows = getDbInstance()
    .prepare("SELECT * FROM clinic_whatsapp_account WHERE clinic_id = ? ORDER BY id")
    .all(clinicId) as ClinicWhatsAppAccount[];
  return rows.map(toAccount);
}

/** Revoke a clinic's number link (soft, keeps the audit trail). Returns true when a row changed. */
export function unlinkWhatsAppAccount(id: number): boolean {
  const info = getDbInstance()
    .prepare("UPDATE clinic_whatsapp_account SET status = 'revoked' WHERE id = ?")
    .run(id);
  return info.changes > 0;
}

/** Resolve the clinic that owns `to_number` (the webhook's receiving number — FR-003). */
/**
 * This clinic's own Cloud API credentials (2026-12-13).
 *
 * A clinic sends on its own number id with its own token. Missing credentials return null so the
 * caller can fail closed: the outbound path must never borrow another clinic's number or token.
 */
export function cloudCredentialsForClinic(
  clinicId: number,
): { phone_number_id: string; access_token: string } | null {
  const row = getDbInstance()
    .prepare(
      `SELECT phone_number_id, access_token FROM clinic_whatsapp_account
        WHERE clinic_id = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(clinicId) as { phone_number_id?: string; access_token?: string } | undefined;
  if (!row?.phone_number_id || !row?.access_token) return null;
  return { phone_number_id: row.phone_number_id, access_token: row.access_token };
}

/** Set (or clear) a clinic's own Cloud API token. The token is never logged or echoed back. */
export function setCloudToken(clinicId: number, accessToken: string): boolean {
  const result = getDbInstance()
    .prepare(`UPDATE clinic_whatsapp_account SET access_token = ? WHERE clinic_id = ? AND status = 'active'`)
    .run(accessToken, clinicId);
  return Number(result.changes) > 0;
}

export function resolveClinicByToNumber(toNumber: string): Clinic | null {
  const row = getDbInstance()
    .prepare(
      `SELECT c.id FROM clinic_whatsapp_account w
       JOIN clinic c ON c.id = w.clinic_id
       WHERE w.to_number = ? AND w.status = 'active'`,
    )
    .get(toNumber) as { id: number } | undefined;
  if (!row) return null;
  return getClinicById(row.id);
}

/** Resolve the clinic that owns a Meta `phone_number_id` (FR-003). */
export function resolveClinicByPhoneNumberId(phoneNumberId: string): Clinic | null {
  const row = getDbInstance()
    .prepare(
      `SELECT c.id FROM clinic_whatsapp_account w
       JOIN clinic c ON c.id = w.clinic_id
       WHERE w.phone_number_id = ? AND w.status = 'active'`,
    )
    .get(phoneNumberId) as { id: number } | undefined;
  if (!row) return null;
  return getClinicById(row.id);
}