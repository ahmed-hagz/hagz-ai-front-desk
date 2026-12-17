/**
 * Which of the clinic's services a booking is for (2026-12-11 round 23).
 *
 * The engine had no idea of a service at all: the model returned a free string in `reason`, it was
 * written onto the appointment, and the price was looked up later by matching that string against
 * the price list. On a clinic with more than one service that meant a booking could be written with
 * no service chosen, and the price then fell back to the first price-list entry — a number nobody
 * chose. This module is the single place that answers "which service is this booking for".
 */
import type { Clinic, Service } from "./db/clinic.js";

/** The same normalisation the price lookup uses, so both agree on what matches what. */
export function normService(s: string): string {
  return (s ?? "")
    .toString()
    .replace(/[\u064B-\u0652\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every service the clinic offers. `clinic.services` only (2026-12-11 round 23): signup seeds the
 * price list with a default «كشف عام», so reading names from it invented a service the clinic never
 * listed — a one-service «أسنان» clinic resolved to two, and a model reason of «كشف» resolved to the
 * phantom «كشف عام». The price list supplies prices, never services.
 */
export function clinicServiceNames(clinic: Clinic | null | undefined): string[] {
  const out: string[] = [];
  for (const s of (clinic?.services ?? []) as Service[]) {
    const trimmed = (s?.name ?? "").trim();
    if (trimmed && !out.some((n) => normService(n) === normService(trimmed))) out.push(trimmed);
  }
  return out;
}

/**
 * The clinic's service this text is about, or null when the text does not name one. An exact name
 * wins over a substring, so «استشارة» does not become «كشف» on a clinic that lists both.
 */
export function resolveService(clinic: Clinic | null | undefined, text: string | null | undefined): string | null {
  const names = clinicServiceNames(clinic);
  const t = normService(text ?? "");
  if (!t) return null;
  const exact = names.find((n) => normService(n) === t);
  if (exact) return exact;
  const inside = names.find((n) => {
    const svc = normService(n);
    return svc.includes(t) || t.includes(svc);
  });
  return inside ?? null;
}

/** Is this clinic's booking flow one where a service has to be chosen before a booking is written? */
export function needsServiceChoice(clinic: Clinic | null | undefined): boolean {
  return clinicServiceNames(clinic).length > 1;
}
