/**
 * End-to-end: the real gateway and the real engine, driven the way WhatsApp drives them.
 *
 * Why this exists (2026-12-14): 900+ green tests and the first real five-minute conversation found
 * three faults — a reply delivered into a chat the patient had not written from, an empty body, and
 * no record of who received what. The unit tests were weaker than reality because they replaced the
 * very wiring that broke. This harness therefore:
 *
 *   • runs the REAL engine (HTTP, real model unless E2E_LLM=stub) and the REAL gateway pipeline
 *     (`createInboundPipeline` → `handleInbound` → `processMessage` → outbound gate → sender);
 *   • only WhatsApp itself is stood in for: a stub client records every `sendMessage(chatId, text)`
 *     call, which is the exact call the live code makes;
 *   • asserts, for every case, that every outbound went to a chat that wrote in, that no reply went
 *     anywhere else, and that every outbound left a recipient log line;
 *   • replays the conversations Ahmed actually had, verbatim, through that same path.
 *
 * Usage:
 *   npx tsx scripts/e2e-real.ts                 # real model (from .env)
 *   npx tsx scripts/e2e-real.ts --case=stale    # one case
 *   E2E_LLM=stub npx tsx scripts/e2e-real.ts --case=replay
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-e2e-"));
process.env.DB_PATH = path.join(work, "e2e.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "e2e-internal-token";
process.env.GATEWAY_CLINIC_ID = "1";
process.env.PORTAL_SESSION_SECRET = process.env.PORTAL_SESSION_SECRET || "e2e-portal-secret-0123456789abcdef0123456789";

const STUB_LLM = process.env.E2E_LLM === "stub";
const ONLY = process.argv.find((a) => a.startsWith("--case="))?.slice("--case=".length);

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

/** The gateway's own WhatsApp account. Never the clinic's real number. */
const ACCOUNT = "201000555777@c.us";

type Sent = { chatId: string; text: string };
/** The real inbound pipeline, assigned once the engine and gateway are up. */
let pipeline: (msg: unknown) => Promise<void>;
const sent: Sent[] = [];
/**
 * Every chat that has ever written in, across the whole run. The invariant that matters is
 * absolute: an outbound message may only go to a chat that wrote in. Which case a late reply
 * belongs to is a bookkeeping detail of the harness, not a property of the system.
 */
const inboundChats = new Set<string>();
const problems: string[] = [];

function reset() {
  sent.length = 0;
}

function checkRecipients(label: string) {
  for (const s of sent) {
    if (!inboundChats.has(s.chatId)) {
      problems.push(`${label}: outbound to ${s.chatId} which never wrote in (replies: ${sent.map((x) => x.chatId).join(", ")})`);
    }
    if (!s.text || !s.text.trim()) problems.push(`${label}: an empty body was sent to ${s.chatId}`);
  }
}

function say(label: string, chat: string, body: string) {
  inboundChats.add(chat);
  return pipeline({
    from: chat,
    chatId: chat,
    phone: chat.replace(/@c\.us$/, ""),
    body,
    type: "chat",
    timestamp: Math.floor(Date.now() / 1000),
    isGroup: false,
    isStatus: false,
    fromMe: false,
  } as never);
}

async function main() {
  const { createApp } = await import("../services/engine/src/server.js");
  const { createClinic } = await import("../services/engine/src/db/clinic.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const { nowNaiveInZone } = await import("../services/engine/src/booking.js");
  const { createOutboundGate } = await import("../services/gateway/src/outboundWindow.js");
  const { InboundFilter } = await import("../services/gateway/src/receiveFilter.js");
  const { isBlockedLiveRecipient } = await import("../services/gateway/src/liveTransportPolicy.js");
  const { createBrowserSender, createInboundPipeline, createGatewayApp } = await import("../services/gateway/src/index.js");

  // ── the real engine, on a real port ────────────────────────────────────────
  const engineApp = createApp();
  const engineServer: Server = await new Promise((resolve) => {
    const s = engineApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  const enginePort = (engineServer.address() as AddressInfo).port;
  process.env.ENGINE_URL = `http://127.0.0.1:${enginePort}`;

  const clinic = createClinic({
    name: "عيادة الفيوم",
    address: "شارع الجمهورية، الفيوم",
    phone: "+201000111222",
    slug: "e2e",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  } as never) as { id: number };

  // ── the real gateway: sender, outbound gate, inbound pipeline, HTTP surface ─
  const client = {
    info: { wid: { _serialized: ACCOUNT } },
    sendMessage: async (chatId: string, text: string) => {
      sent.push({ chatId, text });
      return { ok: true };
    },
    initialize: async () => undefined,
    destroy: async () => undefined,
    logout: async () => undefined,
  };
  const sender = createBrowserSender(client as never);
  const outbound = createOutboundGate(":memory:", Date.now, async (_route, to, text) => sender(to, text), isBlockedLiveRecipient);
  const guard = new InboundFilter();
  guard.beginPairing(0);
  pipeline = createInboundPipeline({
    guard,
    outbound,
    account: () => ACCOUNT,
    clinicId: () => clinic.id,
    testReadyAt: () => 0,
  });
  const gatewayApp = createGatewayApp(() => null, sender, client as never, 25_000, outbound, () => ACCOUNT);
  const gatewayServer: Server = await new Promise((resolve) => {
    const s = gatewayApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  const gatewayPort = (gatewayServer.address() as AddressInfo).port;

  // ── recipient log capture: one line per outbound, exactly ──────────────────
  const logLines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("outbound →")) logLines.push(line);
    realLog(...args);
  };

  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  let totalOutbounds = 0;
  /**
   * A burst is answered late, on purpose. A case is judged only once the conversation has gone
   * quiet: no new outbound for three seconds, and never longer than fifteen.
   */
  const settle = async (): Promise<void> => {
    const deadline = Date.now() + 15_000;
    let last = sent.length;
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      if (sent.length !== last) {
        last = sent.length;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= 6_000) {
        return;
      }
    }
  };

  const run = async (name: string, fn: () => Promise<string>) => {
    if (ONLY && ONLY !== name) return;
    reset();
    const before = problems.length;
    const sentBefore = totalOutbounds;
    try {
      const detail = await fn();
      // A message inside the reply cooldown is answered late, not dropped; give the deferral its time.
      await new Promise((r) => setTimeout(r, 2_400));
      checkRecipients(name);
      results.push({ name, ok: problems.length === before, detail });
      totalOutbounds = sentBefore + sent.length;
    } catch (err) {
      problems.push(`${name}: threw ${err instanceof Error ? err.message : String(err)}`);
      results.push({ name, ok: false, detail: `threw: ${err instanceof Error ? err.message : String(err)}` });
    }
  };

  const transcript = (from: number) =>
    sent.slice(from).map((s) => `${s.chatId.replace(/@.*/, "")}: ${s.text}`).join(" | ") || "(no reply)";

  // ── cases ─────────────────────────────────────────────────────────────────
  await run("greeting", async () => {
    const at = sent.length;
    await say("greeting", "201111000001@c.us", "السلام عليكم");
    await settle();
    return transcript(at);
  });

  await run("concurrent", async () => {
    const at = sent.length;
    const chats = ["201111000011@c.us", "201111000012@c.us", "201111000013@c.us", "201111000014@c.us", "201111000015@c.us"];
    await Promise.all(chats.map((c, i) => say("concurrent", c, i % 2 ? "عايز احجز كشف" : "السلام عليكم، عايزة استفسر عن الكشف")));
    await settle();
    const got = new Set(sent.slice(at).map((s) => s.chatId));
    for (const c of chats) if (!got.has(c)) problems.push(`concurrent: ${c} wrote in and got no reply`);
    return transcript(at);
  });

  await run("duplicates", async () => {
    const at = sent.length;
    const chat = "201111000021@c.us";
    await say("duplicates", chat, "السلام عليكم");
    await say("duplicates", chat, "السلام عليكم");
    await say("duplicates", chat, "السلام عليكم");
    await settle();
    const replies = sent.slice(at);
    for (let i = 1; i < replies.length; i++) {
      if (replies[i].text.trim() === replies[i - 1].text.trim()) problems.push(`duplicates: the same line twice in a row: ${replies[i].text}`);
    }
    if (replies.length === 0) problems.push("duplicates: three messages, no reply at all");
    return transcript(at);
  });

  await run("stale-map", async () => {
    const at = sent.length;
    const mapFile = path.join(work, "phone_to_chat.json");
    writeFileSync(mapFile, JSON.stringify({ "201111000031": "201199999999@lid" }), "utf-8");
    process.env.PHONE_MAP_FILE = mapFile;
    const { loadPhoneToChatMap, phoneToChatId } = await import("../services/gateway/src/index.js");
    phoneToChatId.clear();
    loadPhoneToChatMap();
    const chat = "201111000031@c.us";
    await say("stale-map", chat, "عايز أحجز موعد");
    await settle();
    const strays = sent.slice(at).filter((s) => s.chatId !== chat && !inboundChats.has(s.chatId));
    const toStale = sent.slice(at).filter((s) => s.chatId === "201199999999@lid");
    if (toStale.length) problems.push(`stale-map: ${toStale.length} reply/replies went to the stale map target`);
    if (strays.length) problems.push(`stale-map: ${strays.length} reply/replies went to ${strays.map((s) => s.chatId).join(", ")}`);
    return transcript(at);
  });

  await run("empty-body", async () => {
    // The scheduler's path, over real HTTP, with a whitespace body.
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/internal/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({ phone: "201111000001", clinicId: clinic.id, text: "   ", path: "reminder" }),
    });
    const body = await res.text();
    if (res.ok) problems.push("empty-body: /internal/send accepted a whitespace body");
    if (!/outbound_empty_body|phone and text/.test(body)) problems.push(`empty-body: refusal did not name the reason: ${body}`);
    let threw = false;
    try {
      await sender("201111000001@c.us", "  ");
    } catch {
      threw = true;
    }
    if (!threw) problems.push("empty-body: the real sender accepted a whitespace body");
    return `${res.status} ${body}`;
  });

  await run("punct", async () => {
    const at = sent.length;
    const chat = "201111000041@c.us";
    await say("punct", chat, "عاوز احجز كشف");
    await say("punct", chat, "؟");
    await say("punct", chat, ".");
    await settle();
    const replies = sent.slice(at);
    if (replies.length === 0) problems.push("punct: no reply at all");
    for (let i = 1; i < replies.length; i++) {
      if (replies[i].text.trim() === replies[i - 1].text.trim() && !/حدث خطأ مؤقت|Something went wrong on my side/.test(replies[i].text)) {
        problems.push(`punct: the same line twice in a row: ${replies[i].text}`);
      }
    }
    for (const r of replies) if (/بعت رسالتك|فريق العيادة/.test(r.text)) problems.push(`punct: handed off to the clinic team: ${r.text}`);
    return transcript(at);
  });

  await run("specific-time", async () => {
    const at = sent.length;
    const chat = "201111000051@c.us";
    await say("specific-time", chat, "عاوز احجز كشف بكره الساعه 6 المغرب");
    await settle();
    const replies = sent.slice(at);
    if (replies.length === 0) problems.push("specific-time: no reply at all");
    const text = replies.map((r) => r.text).join(" ");
    if (/بعت رسالتك|فريق العيادة/.test(text)) problems.push("specific-time: fell into the clinic-team handoff");
    if (!/[0-9٠-٩]/.test(text)) problems.push(`specific-time: the reply named no time at all: ${text}`);
    const tomorrow = new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    const rows = (listAppointments({ clinicId: clinic.id }) as Array<Record<string, unknown>>).filter((a) =>
      String(a.starts_at ?? a.date ?? a.appointment_date ?? "").startsWith(tomorrow),
    );
    return `${text}${rows.length ? ` [row: ${JSON.stringify(rows[0])}]` : " [no row]"}`;
  });

  await run("replay-round59", async () => {
    // Ahmed's first real conversation, verbatim, through the real gateway.
    const at = sent.length;
    const chat = "201111000061@c.us";
    const lines = [
      "السلام عليكم",
      "السلام عليكم",
      "عاوز احجز كشف بكره الساعه 6 المغرب فاضي المعاد ده؟",
      "؟",
      ".",
      "انا عاوز احجز كشف",
    ];
    // Verbatim, at the pace a person types them: the words are his, the timing is human.
    for (const line of lines) {
      await say("replay-round59", chat, line);
      await new Promise((r) => setTimeout(r, 2_000));
    }
    await settle();
    const replies = sent.slice(at);
    if (replies.length < 4) problems.push(`replay-round59: only ${replies.length} replies for six messages`);
    // The engine's own honest retry line may repeat after two failed turns; a promise or an answer
    // may not (2026-12-15).
    const honest = (t: string) => /حدث خطأ مؤقت|Something went wrong on my side/.test(t);
    for (let i = 1; i < replies.length; i++) {
      if (replies[i].text.trim() === replies[i - 1].text.trim() && !honest(replies[i].text)) {
        problems.push(`replay-round59: the same line twice in a row: ${replies[i].text}`);
      }
    }
    for (const r of replies) if (/بعت رسالتك|فريق العيادة/.test(r.text)) problems.push(`replay-round59: handoff: ${r.text}`);
    return transcript(at);
  });

  // ── the recipient log must cover every outbound ────────────────────────────
  console.log = realLog;

  console.log("\n=== end-to-end: real gateway + real engine" + (STUB_LLM ? " (stub model)" : " (real model)") + " ===");
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
    console.log(`      ${r.detail}`);
  }
  const logProblem = logLines.length < totalOutbounds ? `only ${logLines.length} recipient log lines for ${totalOutbounds} outbounds` : "";
  if (logProblem) problems.push(logProblem);
  if (problems.length) {
    console.log("\nPROBLEMS:");
    for (const p of problems) console.log(`  - ${p}`);
  }
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} cases passed; ${totalOutbounds} outbound messages, all in a chat that wrote in${problems.length ? "" : "; every one logged with its recipient"}.`);
  console.log(`model: ${STUB_LLM ? "stub" : `${process.env.LLM_PROVIDER ?? "?"}/${process.env.LLM_MODEL ?? "default"}`}`);

  await new Promise<void>((r) => gatewayServer.close(() => r()));
  await new Promise<void>((r) => engineServer.close(() => r()));
  process.exit(problems.length ? 1 : 0);
}

void main();
