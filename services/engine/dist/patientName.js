/**
 * What a patient's name is allowed to be (2026-12-11).
 *
 * A name reaches the database from a model reading free text, so it can arrive as anything: three
 * hundred characters, one letter, a row of digits, markup. The dashboard escapes what it renders,
 * so this is data quality, not a security boundary: cap the length, strip control characters and
 * whitespace noise, and otherwise leave the name alone — names are not ours to police.
 */
export const PATIENT_NAME_MAX = 80;
export function cleanPatientName(raw) {
    if (typeof raw !== "string")
        return null;
    const text = raw
        // Control characters, bidi overrides and zero-width marks: invisible in the dashboard and in
        // the CSV, so they only ever hide what the name really is.
        .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!text)
        return null;
    return text.slice(0, PATIENT_NAME_MAX).trim() || null;
}
