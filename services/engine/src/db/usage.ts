/**
 * Per-clinic usage (2026-12-09): what each clinic costs, measured from the provider's own token
 * counts rather than estimated.
 *
 * One row per clinic per local day. The portal reads it so an owner (or the operator) can see the
 * turns and tokens a clinic is burning, which is what a subscription price gets set against.
 * See MODEL-ECONOMICS.md for the money side.
 */
import { getDbInstance } from "../db.js";

export interface ClinicUsageDay {
  clinic_id: number;
  day: string;
  turns: number;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

/** Local calendar day (Africa/Cairo) as YYYY-MM-DD. */
export function usageDay(now: Date = new Date(), tz = "Africa/Cairo"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export interface TurnUsage {
  promptTokens?: number;
  completionTokens?: number;
  requests?: number;
}

/** Record one answered turn against a clinic. Cheap enough to run on every turn. */
export function recordTurn(clinicId: number, usage: TurnUsage = {}, now: Date = new Date()): void {
  if (!Number.isFinite(clinicId)) return;
  getDbInstance()
    .prepare(
      `INSERT INTO clinic_usage_daily (clinic_id, day, turns, requests, prompt_tokens, completion_tokens)
       VALUES (?, ?, 1, ?, ?, ?)
       ON CONFLICT(clinic_id, day) DO UPDATE SET
         turns = turns + 1,
         requests = requests + excluded.requests,
         prompt_tokens = prompt_tokens + excluded.prompt_tokens,
         completion_tokens = completion_tokens + excluded.completion_tokens`,
    )
    .run(
      clinicId,
      usageDay(now),
      Math.max(1, usage.requests ?? 1),
      Math.max(0, usage.promptTokens ?? 0),
      Math.max(0, usage.completionTokens ?? 0),
    );
}

export function getUsageToday(clinicId: number, now: Date = new Date()): ClinicUsageDay {
  const day = usageDay(now);
  const row = getDbInstance()
    .prepare("SELECT * FROM clinic_usage_daily WHERE clinic_id = ? AND day = ?")
    .get(clinicId, day) as ClinicUsageDay | undefined;
  return (
    row ?? {
      clinic_id: clinicId,
      day,
      turns: 0,
      requests: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
    }
  );
}

/** Every clinic's usage for one day, for the operator view. */
export function listUsageToday(now: Date = new Date()): ClinicUsageDay[] {
  return getDbInstance()
    .prepare("SELECT * FROM clinic_usage_daily WHERE day = ? ORDER BY turns DESC")
    .all(usageDay(now)) as ClinicUsageDay[];
}
