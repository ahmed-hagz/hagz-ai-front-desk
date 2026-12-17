/**
 * Prove the UI-saved configuration reaches the bot: the engine computes the slots, the stub
 * model only repeats them, so every time printed here comes from the clinic's real settings.
 */
const BASE = process.env.PORTAL_BASE ?? "http://127.0.0.1:3100";
const TOKEN = process.env.INTERNAL_API_TOKEN ?? "ui-token";
const CLINIC_ID = Number(process.env.CLINIC_ID ?? 2);
const EMAIL = process.env.OWNER_EMAIL!;
const PASSWORD = process.env.OWNER_PASSWORD!;

const login = await fetch(`${BASE}/api/portal/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
const loginData: any = await login.json();
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
console.log("login:", login.status, "clinic:", loginData?.clinic?.id ?? loginData?.user?.clinic_id, "cookie:", cookie.slice(0, 12) + "...");

const ask = async (phone: string, text: string) => {
  const res = await fetch(`${BASE}/internal/event`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-token": TOKEN },
    body: JSON.stringify({
      type: "message.created",
      payload: { clinic_id: CLINIC_ID, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    }),
  });
  const body: any = await res.json().catch(() => ({}));
  console.log(`patient: ${text}`);
  console.log(`hagz   : ${body?.reply ?? JSON.stringify(body)}`);
  return String(body?.reply ?? "");
};

const settings = async (patch: Record<string, unknown>) => {
  const cur: any = await (await fetch(`${BASE}/api/portal/clinic/settings`, { headers: { cookie } })).json();
  const clinic = cur.clinic ?? cur;
  const res = await fetch(`${BASE}/api/portal/clinic/settings`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      name: clinic.name,
      address: clinic.address,
      phone: clinic.phone,
      working_hours: clinic.working_hours,
      slot_minutes: clinic.slot_minutes,
      doctors: clinic.doctors,
      price_list: clinic.price_list,
      breaks: clinic.breaks,
      holidays: clinic.holidays,
      tz: clinic.tz,
      min_lead_minutes: clinic.min_lead_minutes,
      booking_horizon_days: clinic.booking_horizon_days,
      ...patch,
    }),
  });
  const out: any = await res.json().catch(() => ({}));
  console.log(`settings patch ${JSON.stringify(patch).slice(0, 90)} -> ${res.status}`);
  return out;
};

console.log("\n=== clinic as saved from the portal UI ===");
const shown: any = await (await fetch(`${BASE}/api/portal/clinic/settings`, { headers: { cookie } })).json();
const c = shown.clinic ?? shown;
console.log(JSON.stringify({
  name: c.name, tz: c.tz, slot: c.slot_minutes, minLead: c.min_lead_minutes, horizon: c.booking_horizon_days,
  hours: c.working_hours, breaks: c.breaks, holidays: c.holidays,
  doctors: (c.doctors ?? []).map((d: any) => ({ name: d.name, spec: d.specialty, hours: d.working_hours, off: d.days_off, slot: d.slot_minutes })),
  prices: c.price_list,
}, null, 1));

console.log("\n=== conversations against that clinic ===");
await ask("01555000001", "عايز أحجز موعد");
await ask("01555000001", "ينفع يوم الجمعة؟");
await ask("01555000002", "فيه مواعيد بكرة؟");
await ask("01555000003", "عايز مواعيد بكرة بعد الضهر");
await ask("01555000004", "عايز أحجز مع د. كريم فؤاد");
await ask("01555000005", "عايز أحجز مع د. منى حسن");
await ask("01555000006", "مواعيد يوم الأحد؟");

console.log("\n=== change one setting in the UI API: open Friday ===");
await settings({
  working_hours: { ...c.working_hours, fri: [["10:00", "18:00"]] },
});
await ask("01555000008", "ينفع أحجز يوم الجمعة؟");

console.log("\n=== change slot length 30 -> 20 minutes ===");
await settings({ slot_minutes: 20 });
await ask("01555000007", "عايز أحجز موعد بكرة");
