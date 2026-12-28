import { randomUUID } from "node:crypto";
import { doctorKey } from "../doctors.js";
/**
 * Clinic db module (T013, constitution IX) — the tenant root.
 *
 * Multi-tenant (TASKS-001): `id INTEGER PRIMARY KEY` stays the internal `clinic_id`
 * (matches the FK references already on customer/appointment/knowledge_base/
 * conversation_state/audit_log — no ID migration), and a unique `slug` carries the
 * human-readable public identity (FR-001: equal public names allowed, slug unique).
 * `status` (pending/active/suspended) gates onboarding + billing; `plan` labels the
 * subscription (US4).
 *
 * JSON TEXT columns (working_hours, reminder_leads, services, doctors, price_list) are
 * serialized on write and parsed on read so callers work with plain objects/arrays.
 *
 * Back-compat for the live single-clinic flow: `getClinic()` / `ensureClinicId()` /
 * `upsertClinic()` / `bootstrapClinic()` still operate on id = 1 (the engine server's
 * pre-multi-tenant entry point), while the new multi-tenant API (`createClinic`,
 * `getClinicById`, `getClinicBySlug`, `setClinicStatus`, `updateClinic`, `listClinics`)
 * is what onboarding + the dashboard will use.
 */
import { getDbInstance, withImmediateTransaction } from "../db.js";
import { AppError } from "../errors.js";

export type DayKey = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

/** Clinic-local weekly working-hours template: day → sorted half-open [HH:MM, HH:MM] ranges. */
export type WorkingHours = Partial<Record<DayKey, [string, string][]>>;

export type ClinicStatus = "pending" | "active" | "suspended";

export interface Service {
  name: string;
  /** Optional English name, used only in English replies. */
  name_en?: string;
  description?: string;
}

/**
 * Per-doctor schedule override. A clinic can run one doctor (everything inherited from the
 * clinic) or many with different days/hours. `working_hours` replaces the clinic template for
 * the days it lists (an empty array means that doctor does not work that day); `days_off` is a
 * weekly off pattern; `breaks` are that doctor's own daily pauses.
 */
export interface Doctor {
  /**
   * Stable identity (2026-12-11). A doctor's name is how they are addressed and can be edited; it
   * cannot be their identity, or renaming one re-opens every slot they had booked. Assigned on
   * save when missing, and preserved across a rename because the settings page sends it back.
   */
  id?: string;
  name: string;
  specialty?: string;
  working_hours?: WorkingHours;
  days_off?: DayKey[];
  slot_minutes?: number;
  breaks?: BreakWindow[];
}

/** A one-off closure: a single date, or an inclusive `date`→`to` range (clinic-local). */
export interface Holiday {
  date: string; // YYYY-MM-DD
  to?: string; // YYYY-MM-DD inclusive; omitted = one day
  reason?: string;
}

/** A daily pause inside working hours (clinic-wide or per doctor). `days` limits it to those weekdays. */
export interface BreakWindow {
  start: string; // HH:MM
  end: string; // HH:MM
  days?: DayKey[];
}

export interface PriceItem {
  service: string;
  /** Optional English name, used only in English replies. Never machine-translated (2026-12-19). */
  service_en?: string;
  price: number;
  currency?: string;
}

export interface Clinic {
  id: number;
  name: string;
  name_en?: string | null;
  address_en?: string | null;
  address: string;
  phone: string;
  /** The owner's alert number. Empty means the clinic is not set up to be alerted. */
  alert_phone: string;
  slug: string;
  status: ClinicStatus;
  plan: string | null;
  working_hours: WorkingHours;
  slot_minutes: number;
  tz: string;
  reminder_leads: number[];
  services: Service[];
  doctors: Doctor[];
  price_list: PriceItem[];
  /** One-off closures (holidays, maintenance days). */
  holidays: Holiday[];
  /** Clinic-wide daily breaks applied to every doctor. */
  breaks: BreakWindow[];
  /** Same-day cutoff: a slot must start at least this many minutes from now (0 = off). */
  min_lead_minutes: number;
  /** How many days ahead the bot may offer slots. */
  booking_horizon_days: number;
  /**
   * 1 when the clinic runs on turns rather than appointments (2026-12-21): the patient takes a
   * number for the day and an approximate arrival time instead of a slot.
   */
  queue_mode: number;
}

export interface ClinicInput {
  name: string;
  name_en?: string | null;
  address_en?: string | null;
  address: string;
  phone?: string;
  /** Unique public identifier (FR-001). Auto-generated from `name` when omitted. */
  slug?: string;
  /** Tenant lifecycle (FR-011: pending → active on trial success). Default 'active' for id=1, 'pending' for new clinics. */
  status?: ClinicStatus;
  /** Subscription plan label (US4). NULL = unset. */
  plan?: string;
  working_hours: WorkingHours;
  /** Slot length in minutes — defaults to 20 (operator's plan). */
  slot_minutes?: number;
  tz: string;
  /** Seconds before `start_at` at which reminders fire — defaults to [153600, 7200] (24h, 2h). */
  reminder_leads?: number[];
  services?: Service[];
  doctors?: Doctor[];
  price_list?: PriceItem[];
  holidays?: Holiday[];
  breaks?: BreakWindow[];
  min_lead_minutes?: number;
  booking_horizon_days?: number;
  /** 1 = the clinic runs on turns (number + approximate arrival time), 0 = appointments. */
  queue_mode?: number;
  /** The owner's alert number. Optional here: it is set with setClinicAlertPhone. */
  alert_phone?: string;
}

/** Row as stored (JSON columns still TEXT). */
type ClinicRow = {
  id: number;
  name: string;
  name_en?: string | null;
  address_en?: string | null;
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
  holidays: string;
  breaks: string;
  min_lead_minutes: number;
  booking_horizon_days: number;
  alert_phone: string;
};

/** Raised when a slug is already taken (FR-001). */
export class ClinicSlugConflictError extends AppError {
  constructor(message: string) {
    super("SLUG_CONFLICT", message);
    this.name = "ClinicSlugConflictError";
  }
}

const CLINIC_ID = 1;
const DEFAULT_REMINDER_LEADS = [86400, 7200]; // 24h, 2h in seconds (data-model.md)

/**
 * Default clinic seeded on first boot (T-fix, 2026-08-09). A fresh DB volume used to
 * return null from getClinic() (ensureClinicId only runs on FK writes), so every message
 * hit the "clinic not set" fallback. bootstrapClinic() seeds this so booking works from
 * the first message. The operator's upsertClinic still overrides it in place.
 *
 * ★ SINGLE EDIT POINT FOR DEMO DATA — swap this object with your real clinic profile.
 */
export const DEFAULT_CLINIC: ClinicInput = {
  name: process.env.CLINIC_NAME || "\u0639\u064A\u0627\u062F\u0629 \u0627\u0644\u0646\u0648\u0631 \u0644\u0644\u062a\u062e\u0635\u0635\u0627\u062a \u0627\u0644\u0637\u0628\u064A\u0629",
  name_en: process.env.CLINIC_NAME_EN || null,
  address_en: process.env.CLINIC_ADDRESS_EN || null,
  address: "٢٤ شارع التحرير، الدقي، الجيزة",
  phone: "+201001234567",
  slug: "alnour-clinic",
  status: "active",
  slot_minutes: 20,
  tz: "Africa/Cairo",
  working_hours: {
    sun: [
      ["10:00", "14:00"],
      ["17:00", "21:00"],
    ],
    mon: [
      ["10:00", "14:00"],
      ["17:00", "21:00"],
    ],
    tue: [["10:00", "14:00"]],
    wed: [
      ["10:00", "14:00"],
      ["17:00", "21:00"],
    ],
    thu: [["17:00", "21:00"]],
    sat: [["11:00", "19:00"]],
    // Friday: closed
  },
  services: [
    { name: "كشف عام", description: "فحص وعلاج الأمراض العامة" },
    { name: "متابعة الحالات المزمنة", description: "ضغط، سكر، كوليسترول" },
    { name: "رسم قلب ECG" },
    { name: "أشعة سونار" },
  ],
  doctors: [
    { name: "د. أحمد الشناوي", specialty: "باطنة عامة" },
    { name: "د. سارة عبد العزيز", specialty: "جلدية وتجميل" },
  ],
  price_list: [
    { service: "كشف عام", price: 450, currency: "EGP" },
    { service: "متابعة", price: 250, currency: "EGP" },
    { service: "رسم قلب ECG", price: 200, currency: "EGP" },
    { service: "أشعة سونار", price: 350, currency: "EGP" },
  ],
};

/** Seed the single clinic row (id 1) if none exists yet. Idempotent — never overwrites an operator-configured clinic. */
export function bootstrapClinic(): Clinic {
  const existing = getClinic();
  if (existing) return existing;
  return upsertClinic(DEFAULT_CLINIC);
}

/**
 * Ensure the single clinic row (id 1) exists and return its id. Seeding is idempotent and
 * only inserts a placeholder; the operator's `upsertClinic` replaces it with real config.
 */
export function ensureClinicId(): number {
  const db = getDbInstance();
  const existing = db.prepare("SELECT id FROM clinic WHERE id = ?").get(CLINIC_ID);
  if (existing) return CLINIC_ID;
  db.prepare(
    `INSERT INTO clinic (id, name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
     VALUES (?, '', NULL, '', NULL, '', 'clinic-1', 'active', NULL, '{}', 20, 'UTC', ?, '[]', '[]', '[]', '[]', '[]', 0, 0)`,
  ).run(CLINIC_ID, JSON.stringify(DEFAULT_REMINDER_LEADS));
  return CLINIC_ID;
}

/** ASCII-safe-ish, URL-safe, unicode-preserving slug base from a clinic name (FR-001). */
function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * Resolve `base` to a slug not used by any other clinic row, appending `-2`, `-3`, …
 * Deterministic and race-safe when called inside `withImmediateTransaction`.
 */
function resolveSlug(base: string, db: ReturnType<typeof getDbInstance>, excludeId = -1): string {
  if (!base) base = "clinic";
  let slug = base;
  let n = 2;
  while (db.prepare("SELECT id FROM clinic WHERE slug = ? AND id <> ?").get(slug, excludeId)) {
    slug = `${base}-${n++}`;
  }
  return slug;
}

/** Build the stored row from an input (JSON columns stringified; `id` filled by caller). */
function rowFromInput(
  input: ClinicInput,
  slug: string,
  status: ClinicStatus,
  plan: string | null,
): ClinicRow {
  return {
    id: 0,
    name: input.name,
    name_en: input.name_en ?? null,
    address_en: input.address_en ?? null,
    address: input.address,
    phone: input.phone ?? "",
    slug,
    status,
    plan,
    working_hours: JSON.stringify(input.working_hours),
    slot_minutes: input.slot_minutes ?? 20,
    tz: input.tz || process.env.CLINIC_TZ || "Africa/Cairo",
    reminder_leads: JSON.stringify(input.reminder_leads ?? DEFAULT_REMINDER_LEADS),
    services: JSON.stringify(input.services ?? []),
    doctors: JSON.stringify(normalizeDoctorIds(input.doctors ?? [], [])),
    price_list: JSON.stringify(input.price_list ?? []),
    holidays: JSON.stringify(input.holidays ?? []),
    breaks: JSON.stringify(input.breaks ?? []),
    min_lead_minutes: input.min_lead_minutes ?? 0,
    booking_horizon_days: input.booking_horizon_days ?? 0,
    // The owner's alert number is set through setClinicAlertPhone, not through onboarding yet, so an
    // upsert carries whatever is there rather than clearing it (2026-12-16).
    alert_phone: input.alert_phone ?? "",
  };
}

function parseRow(row: ClinicRow | undefined): Clinic | null {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    name_en: row.name_en ?? null,
    address_en: row.address_en ?? null,
    address: row.address,
    phone: row.phone,
    slug: row.slug,
    status: row.status,
    plan: row.plan,
    working_hours: JSON.parse(row.working_hours) as WorkingHours,
    slot_minutes: row.slot_minutes,
    tz: row.tz,
    reminder_leads: JSON.parse(row.reminder_leads) as number[],
    services: JSON.parse(row.services) as Service[],
    doctors: JSON.parse(row.doctors) as Doctor[],
    price_list: JSON.parse(row.price_list) as PriceItem[],
    holidays: parseJsonArray<Holiday>(row.holidays),
    breaks: parseJsonArray<BreakWindow>(row.breaks),
    min_lead_minutes: row.min_lead_minutes ?? 0,
    alert_phone: (row as { alert_phone?: string }).alert_phone ?? "",
    booking_horizon_days: row.booking_horizon_days ?? 0,
    queue_mode: (row as { queue_mode?: number }).queue_mode ?? 0,
  };
}

/** Tolerant JSON array parse for columns added later (missing/NULL/bad JSON → []). */
function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Insert or replace the single clinic (id = 1). Returns the stored row.
 *
 * WARNING (2026-12-18, learned twice the hard way): this REPLACES clinic id 1. A test that needs a
 * second clinic must not call this — it will silently rewrite the clinic every other case is using,
 * and later cases then run against the wrong hours, the wrong doctors and the wrong prices. Insert a
 * new tenant with createClinic instead, which assigns its own id.
 */
/** Set the number the owner is alerted on. Empty clears it; there is no fallback number. */
export function setClinicAlertPhone(clinicId: number, phone: string): void {
  getDbInstance().prepare("UPDATE clinic SET alert_phone = ? WHERE id = ?").run(String(phone ?? "").trim(), clinicId);
}

export function upsertClinic(input: ClinicInput): Clinic {
  ensureClinicId();
  const db = getDbInstance();
  const row = rowFromInput(
    input,
    input.slug ?? resolveSlug(slugify(input.name), db, CLINIC_ID),
    input.status ?? "active",
    input.plan ?? null,
  );
  row.id = CLINIC_ID;
  db.prepare(
    `INSERT INTO clinic (id, name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
     VALUES (@id, @name, @name_en, @address, @address_en, @phone, @slug, @status, @plan, @working_hours, @slot_minutes, @tz, @reminder_leads, @services, @doctors, @price_list, @holidays, @breaks, @min_lead_minutes, @booking_horizon_days)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       name_en = excluded.name_en,
       address_en = excluded.address_en,
       address = excluded.address,
       phone = excluded.phone,
       slug = excluded.slug,
       status = excluded.status,
       plan = excluded.plan,
       working_hours = excluded.working_hours,
       slot_minutes = excluded.slot_minutes,
       tz = excluded.tz,
       reminder_leads = excluded.reminder_leads,
       services = excluded.services,
       doctors = excluded.doctors,
       price_list = excluded.price_list,
       holidays = excluded.holidays,
       breaks = excluded.breaks,
       min_lead_minutes = excluded.min_lead_minutes,
       booking_horizon_days = excluded.booking_horizon_days`,
  ).run(row);
  const stored = getClinic();
  if (!stored) throw new Error("clinic upsert did not produce a row");
  return stored;
}

/**
 * Create a NEW clinic tenant (onboarding, US2). `id` is auto-assigned (INTEGER PRIMARY
 * KEY). Slug uniqueness (FR-001) is reserved + insert inside `BEGIN IMMEDIATE` so two
 * concurrent creates can never claim the same slug. New clinics default to `pending`.
 */
export function createClinic(input: ClinicInput): Clinic {
  const db = getDbInstance();
  const explicit = input.slug !== undefined && input.slug !== "";
  return withImmediateTransaction(() => {
    const slug = explicit ? input.slug! : resolveSlug(slugify(String(input.name ?? "")), db);
    if (explicit && db.prepare("SELECT id FROM clinic WHERE slug = ?").get(slug)) {
      throw new ClinicSlugConflictError(`slug '${slug}' is already taken`);
    }
    const row = rowFromInput(input, slug, input.status ?? "pending", input.plan ?? null);
    const info = db
      .prepare(
        `INSERT INTO clinic (name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
         VALUES (@name, @name_en, @address, @address_en, @phone, @slug, @status, @plan, @working_hours, @slot_minutes, @tz, @reminder_leads, @services, @doctors, @price_list, @holidays, @breaks, @min_lead_minutes, @booking_horizon_days)`,
      )
      .run(row);
    return parseRow(
      db.prepare("SELECT * FROM clinic WHERE id = ?").get(Number(info.lastInsertRowid)) as
        | ClinicRow
        | undefined,
    )!;
  });
}

/** Read a clinic by its internal id (the tenant key), or `null`. */
export function getClinicById(clinicId: number): Clinic | null {
  const db = getDbInstance();
  const row = db.prepare("SELECT * FROM clinic WHERE id = ?").get(clinicId) as ClinicRow | undefined;
  return parseRow(row);
}

/** Read a clinic by its unique public slug (FR-001), or `null`. */
export function getClinicBySlug(slug: string): Clinic | null {
  const db = getDbInstance();
  const row = db.prepare("SELECT * FROM clinic WHERE slug = ?").get(slug) as ClinicRow | undefined;
  return parseRow(row);
}

/** Read the single clinic (id 1), or `null` — back-compat for the engine's live flow. */
export function getClinic(): Clinic | null {
  return getClinicById(CLINIC_ID);
}

/**
 * The only clinic in the database, or null when there is not exactly one (2026-12-11).
 *
 * "Clinic-less" must never mean "clinic 1": an install whose single clinic has another id was
 * answering clinic-less events with the demo clinic's name, which does not exist.
 */
export function singleClinic(): Clinic | null {
  const rows = getDbInstance().prepare("SELECT * FROM clinic ORDER BY id LIMIT 2").all() as ClinicRow[];
  return rows.length === 1 ? parseRow(rows[0]) : null;
}

/** All clinics ordered by id — platform-admin / billing surfaces. */
export function countClinics(): number {
  const row = getDbInstance().prepare("SELECT COUNT(*) AS n FROM clinic").get() as { n: number };
  return row.n;
}

export function listClinics(): Clinic[] {
  const rows = getDbInstance().prepare("SELECT * FROM clinic ORDER BY id").all() as ClinicRow[];
  return rows.map((r) => parseRow(r)!);
}

/** Transition a clinic's lifecycle status (FR-017 suspend, FR-011 activate). Returns the updated row or null. */
export function setClinicStatus(clinicId: number, status: ClinicStatus): Clinic | null {
  getDbInstance().prepare("UPDATE clinic SET status = ? WHERE id = ?").run(status, clinicId);
  return getClinicById(clinicId);
}

/** Partial update of a clinic (dashboard settings, US3). JSON columns re-stringified. Returns the updated row or null. */
/**
 * Give every doctor an id, keeping the one they already had.
 *
 * Matching is by id first, then by the normalised name, so the list a browser sends back without
 * ids (an older page, a hand-written API call) still keeps the identity of doctors it did not
 * rename. A name it did rename with no id is a new doctor to us; there is nothing to match on.
 */
function normalizeDoctorIds(next: Doctor[], previous: Doctor[]): Doctor[] {
  const byId = new Map(previous.filter((d) => d?.id).map((d) => [String(d.id), d]));
  const byKey = new Map(previous.map((d) => [doctorKey(d?.name), d]));
  return next.map((doctor) => {
    const id = doctor?.id ? String(doctor.id) : "";
    const match = (id && byId.get(id)) || byKey.get(doctorKey(doctor?.name));
    return { ...doctor, id: (match?.id as string | undefined) ?? randomUUID() };
  });
}

export function updateClinic(clinicId: number, input: Partial<ClinicInput>): Clinic | null {
  const db = getDbInstance();
  const scalar: Record<string, string | number | null> = {
    name: "",
    name_en: "",
    address_en: "",
    address: "",
    phone: "",
    slug: "",
    status: "",
    plan: "",
    slot_minutes: 0,
    tz: "",
    min_lead_minutes: 0,
    booking_horizon_days: 0,
    queue_mode: 0,
  };
  const json: Array<keyof ClinicInput> = [
    "working_hours",
    "reminder_leads",
    "services",
    "doctors",
    "price_list",
    "holidays",
    "breaks",
  ];
  const sets: string[] = [];
  const params: Record<string, unknown> = { id: clinicId };

  const stored = getClinicById(clinicId);
  for (const key of Object.keys(input) as Array<keyof ClinicInput>) {
    let value = input[key];
    if (value === undefined) continue;
    if (key === "doctors" && Array.isArray(value)) {
      // Keep each doctor's identity across a rename (2026-12-11): the settings page sends the ids
      // it was given back, so editing a name must not mint a new doctor and re-open their slots.
      value = normalizeDoctorIds(value as Doctor[], stored?.doctors ?? []) as never;
    }
    if (json.includes(key)) {
      sets.push(`${String(key)} = @${String(key)}`);
      params[String(key)] = JSON.stringify(value);
    } else if (key in scalar) {
      sets.push(`${key} = @${String(key)}`);
      params[String(key)] = value as string | number;
    }
  }
  if (sets.length === 0) return getClinicById(clinicId);
  db.prepare(`UPDATE clinic SET ${sets.join(", ")} WHERE id = @id`).run(params);
  return getClinicById(clinicId);
}
