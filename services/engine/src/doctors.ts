/**
 * Doctor identity and the placeholder used when a clinic has no doctor list (2026-12-11).
 *
 * The conflict check compared the doctor name as a raw string, so "سارة" and "د. سارة" were two
 * different doctors and the same slot could be booked twice under one name and its title. And the
 * WhatsApp path wrote "طبيب العيادة" where the manual route wrote "د. الكشف العام", so the two
 * booking paths could never see each other's appointments. One key function, one placeholder.
 */

/** The doctor name both booking paths write when the clinic has no doctors configured. */
export const DEFAULT_DOCTOR_AR = "طبيب العيادة";
export const DEFAULT_DOCTOR_EN = "Doctor";

/**
 * The comparable identity of a doctor name.
 *
 * Titles, diacritics, tatweel, letter variants (أ/إ/آ, ى, ة) and spacing are presentation, not
 * identity: "د. سارة", "سارة" and "د.سارة " are one doctor. Registered on the SQLite connection as
 * `doctor_key` so the overlap query compares the same thing the writes do.
 */
/** The stable id of the doctor a booking names, from the clinic's own list. */
export function doctorIdFor(
  doctors: Array<{ id?: string; name?: string }> | null | undefined,
  name?: string | null,
): string | null {
  if (!name) return null;
  const key = doctorKey(name);
  if (!key) return null;
  const match = (doctors ?? []).find((doctor) => doctorKey(doctor?.name) === key);
  return match?.id ?? null;
}

export function doctorKey(name?: string | null): string {
  if (name === null || name === undefined) return "";
  let key = String(name).normalize("NFKC");
  key = key.replace(/[\u064B-\u0652\u0670\u0640]/g, ""); // Arabic diacritics + tatweel
  key = key.replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");
  key = key.replace(/\s+/g, " ").trim().toLowerCase();
  // A leading title is how the name is addressed, not who the doctor is.
  key = key.replace(/^(?:د\.\s*|د\s+|دكتور\s+|الدكتور\s+|dr\.?\s*|doctor\s+)/u, "");
  key = key.trim();
  // The generic placeholders are one identity too: rows written before this fix carry
  // "د. الكشف العام" (manual route) or "طبيب العيادة" (WhatsApp path) and must meet each other
  // without a data migration.
  return GENERIC_DOCTOR_KEYS.has(key) ? "__clinic_default_doctor__" : key;
}

const GENERIC_DOCTOR_KEYS = new Set([
  "الكشف العام",
  "طبيب العياده",
  "doctor",
  "general examination",
  "general",
]);
