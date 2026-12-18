/**
 * The id forms one patient's row can be keyed by (2026-12-11).
 *
 * Two WhatsApp transports hand the engine the same patient differently: Cloud API delivers bare
 * digits, whatsapp-web.js delivers `201234567890@c.us`, and a contact whose number WhatsApp hides
 * arrives as `998877665@lid`. Rows were written under whichever form arrived and read back by
 * exact match, so one patient could become two rows, and a read in the wrong form found nothing.
 * These helpers are the one place that decides what "the same patient" means.
 */

/** True for WhatsApp's private-contact id (`@lid`): stable, but not a phone number. */
export function isLidId(customerId: string): boolean {
  return /@lid$/i.test(String(customerId ?? ""));
}

/**
 * Every id form the same patient's row may be keyed by.
 *
 * A lid is its own identity: it is not a phone number, so no bare or `@c.us` form can be derived
 * from it, and none is guessed (998877665 is not a dialable number). Everything else maps to bare
 * digits plus the two JID forms the transports use.
 */
export function phoneIdForms(customerId: string): string[] {
  const raw = String(customerId ?? "").trim();
  if (!raw) return [];
  if (isLidId(raw)) return [raw];
  const cleanId = raw.replace(/@.*$/, "");
  return Array.from(new Set([raw, cleanId, `${cleanId}@c.us`, `${cleanId}@s.whatsapp.net`]));
}

/**
 * The comparable key for a stored id, usable in SQL (registered as `phone_key`).
 *
 * Bare digits and the two JID forms collapse to the digits; a lid stays whole, because its digits
 * are not a phone number and must never collide with a real one.
 */
export function phoneKey(customerId: string | null | undefined): string {
  const raw = String(customerId ?? "").trim();
  if (!raw) return "";
  if (isLidId(raw)) return raw.toLowerCase();
  return raw.replace(/@.*$/, "");
}

/**
 * One patient's number in E.164, or null when the digits cannot be one (2026-12-18).
 *
 * `getActiveAppointmentByPhone` used to match on the last nine digits, so any two numbers sharing
 * a tail were treated as the same patient and a stranger was shown someone else's booking. The
 * comparison is now exact, on this key, and a number that cannot be keyed is not a match at all:
 * a missing appointment makes the bot ask, a wrong one makes it discuss a stranger's booking.
 *
 * Accepted: a national number with a trunk zero («01000000020»), an international one with a
 * country code (11-15 digits, «201000000020»), and the «00» international prefix. A bare short
 * number is ambiguous - 10 digits is a national number in dozens of countries - so it is refused
 * rather than guessed into this clinic's country.
 */
export function toE164(raw: string | null | undefined, countryCode = "20"): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;
  const international = digits.startsWith("00") ? digits.slice(2) : digits;
  if (international.startsWith("0")) {
    const national = international.slice(1);
    if (national.length < 8 || national.length > 12) return null;
    return countryCode + national;
  }
  if (international.length >= 11 && international.length <= 15) return international;
  return null;
}
