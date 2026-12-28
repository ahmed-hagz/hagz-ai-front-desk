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
/** Raised when a slug is already taken (FR-001). */
export class ClinicSlugConflictError extends AppError {
    constructor(message) {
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
export const DEFAULT_CLINIC = {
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
export function bootstrapClinic() {
    const existing = getClinic();
    if (existing)
        return existing;
    return upsertClinic(DEFAULT_CLINIC);
}
/**
 * Ensure the single clinic row (id 1) exists and return its id. Seeding is idempotent and
 * only inserts a placeholder; the operator's `upsertClinic` replaces it with real config.
 */
export function ensureClinicId() {
    const db = getDbInstance();
    const existing = db.prepare("SELECT id FROM clinic WHERE id = ?").get(CLINIC_ID);
    if (existing)
        return CLINIC_ID;
    db.prepare(`INSERT INTO clinic (id, name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
     VALUES (?, '', NULL, '', NULL, '', 'clinic-1', 'active', NULL, '{}', 20, 'UTC', ?, '[]', '[]', '[]', '[]', '[]', 0, 0)`).run(CLINIC_ID, JSON.stringify(DEFAULT_REMINDER_LEADS));
    return CLINIC_ID;
}
/** ASCII-safe-ish, URL-safe, unicode-preserving slug base from a clinic name (FR-001). */
function slugify(name) {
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
function resolveSlug(base, db, excludeId = -1) {
    if (!base)
        base = "clinic";
    let slug = base;
    let n = 2;
    while (db.prepare("SELECT id FROM clinic WHERE slug = ? AND id <> ?").get(slug, excludeId)) {
        slug = `${base}-${n++}`;
    }
    return slug;
}
/** Build the stored row from an input (JSON columns stringified; `id` filled by caller). */
function rowFromInput(input, slug, status, plan) {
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
function parseRow(row) {
    if (!row)
        return null;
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
        working_hours: JSON.parse(row.working_hours),
        slot_minutes: row.slot_minutes,
        tz: row.tz,
        reminder_leads: JSON.parse(row.reminder_leads),
        services: JSON.parse(row.services),
        doctors: JSON.parse(row.doctors),
        price_list: JSON.parse(row.price_list),
        holidays: parseJsonArray(row.holidays),
        breaks: parseJsonArray(row.breaks),
        min_lead_minutes: row.min_lead_minutes ?? 0,
        alert_phone: row.alert_phone ?? "",
        booking_horizon_days: row.booking_horizon_days ?? 0,
        queue_mode: row.queue_mode ?? 0,
    };
}
/** Tolerant JSON array parse for columns added later (missing/NULL/bad JSON → []). */
function parseJsonArray(raw) {
    if (!raw)
        return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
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
export function setClinicAlertPhone(clinicId, phone) {
    getDbInstance().prepare("UPDATE clinic SET alert_phone = ? WHERE id = ?").run(String(phone ?? "").trim(), clinicId);
}
export function upsertClinic(input) {
    ensureClinicId();
    const db = getDbInstance();
    const row = rowFromInput(input, input.slug ?? resolveSlug(slugify(input.name), db, CLINIC_ID), input.status ?? "active", input.plan ?? null);
    row.id = CLINIC_ID;
    db.prepare(`INSERT INTO clinic (id, name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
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
       booking_horizon_days = excluded.booking_horizon_days`).run(row);
    const stored = getClinic();
    if (!stored)
        throw new Error("clinic upsert did not produce a row");
    return stored;
}
/**
 * Create a NEW clinic tenant (onboarding, US2). `id` is auto-assigned (INTEGER PRIMARY
 * KEY). Slug uniqueness (FR-001) is reserved + insert inside `BEGIN IMMEDIATE` so two
 * concurrent creates can never claim the same slug. New clinics default to `pending`.
 */
export function createClinic(input) {
    const db = getDbInstance();
    const explicit = input.slug !== undefined && input.slug !== "";
    return withImmediateTransaction(() => {
        const slug = explicit ? input.slug : resolveSlug(slugify(String(input.name ?? "")), db);
        if (explicit && db.prepare("SELECT id FROM clinic WHERE slug = ?").get(slug)) {
            throw new ClinicSlugConflictError(`slug '${slug}' is already taken`);
        }
        const row = rowFromInput(input, slug, input.status ?? "pending", input.plan ?? null);
        const info = db
            .prepare(`INSERT INTO clinic (name, name_en, address, address_en, phone, slug, status, plan, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list, holidays, breaks, min_lead_minutes, booking_horizon_days)
         VALUES (@name, @name_en, @address, @address_en, @phone, @slug, @status, @plan, @working_hours, @slot_minutes, @tz, @reminder_leads, @services, @doctors, @price_list, @holidays, @breaks, @min_lead_minutes, @booking_horizon_days)`)
            .run(row);
        return parseRow(db.prepare("SELECT * FROM clinic WHERE id = ?").get(Number(info.lastInsertRowid)));
    });
}
/** Read a clinic by its internal id (the tenant key), or `null`. */
export function getClinicById(clinicId) {
    const db = getDbInstance();
    const row = db.prepare("SELECT * FROM clinic WHERE id = ?").get(clinicId);
    return parseRow(row);
}
/** Read a clinic by its unique public slug (FR-001), or `null`. */
export function getClinicBySlug(slug) {
    const db = getDbInstance();
    const row = db.prepare("SELECT * FROM clinic WHERE slug = ?").get(slug);
    return parseRow(row);
}
/** Read the single clinic (id 1), or `null` — back-compat for the engine's live flow. */
export function getClinic() {
    return getClinicById(CLINIC_ID);
}
/**
 * The only clinic in the database, or null when there is not exactly one (2026-12-11).
 *
 * "Clinic-less" must never mean "clinic 1": an install whose single clinic has another id was
 * answering clinic-less events with the demo clinic's name, which does not exist.
 */
export function singleClinic() {
    const rows = getDbInstance().prepare("SELECT * FROM clinic ORDER BY id LIMIT 2").all();
    return rows.length === 1 ? parseRow(rows[0]) : null;
}
/** All clinics ordered by id — platform-admin / billing surfaces. */
export function countClinics() {
    const row = getDbInstance().prepare("SELECT COUNT(*) AS n FROM clinic").get();
    return row.n;
}
export function listClinics() {
    const rows = getDbInstance().prepare("SELECT * FROM clinic ORDER BY id").all();
    return rows.map((r) => parseRow(r));
}
/** Transition a clinic's lifecycle status (FR-017 suspend, FR-011 activate). Returns the updated row or null. */
export function setClinicStatus(clinicId, status) {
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
function normalizeDoctorIds(next, previous) {
    const byId = new Map(previous.filter((d) => d?.id).map((d) => [String(d.id), d]));
    const byKey = new Map(previous.map((d) => [doctorKey(d?.name), d]));
    return next.map((doctor) => {
        const id = doctor?.id ? String(doctor.id) : "";
        const match = (id && byId.get(id)) || byKey.get(doctorKey(doctor?.name));
        return { ...doctor, id: match?.id ?? randomUUID() };
    });
}
export function updateClinic(clinicId, input) {
    const db = getDbInstance();
    const scalar = {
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
    const json = [
        "working_hours",
        "reminder_leads",
        "services",
        "doctors",
        "price_list",
        "holidays",
        "breaks",
    ];
    const sets = [];
    const params = { id: clinicId };
    const stored = getClinicById(clinicId);
    for (const key of Object.keys(input)) {
        let value = input[key];
        if (value === undefined)
            continue;
        if (key === "doctors" && Array.isArray(value)) {
            // Keep each doctor's identity across a rename (2026-12-11): the settings page sends the ids
            // it was given back, so editing a name must not mint a new doctor and re-open their slots.
            value = normalizeDoctorIds(value, stored?.doctors ?? []);
        }
        if (json.includes(key)) {
            sets.push(`${String(key)} = @${String(key)}`);
            params[String(key)] = JSON.stringify(value);
        }
        else if (key in scalar) {
            sets.push(`${key} = @${String(key)}`);
            params[String(key)] = value;
        }
    }
    if (sets.length === 0)
        return getClinicById(clinicId);
    db.prepare(`UPDATE clinic SET ${sets.join(", ")} WHERE id = @id`).run(params);
    return getClinicById(clinicId);
}
