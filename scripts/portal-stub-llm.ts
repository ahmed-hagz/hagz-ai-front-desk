/** Deterministic stand-in for the LLM provider: echoes the slot times the engine computed. */
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const LOG = "/tmp/portal-ui/llm-requests.jsonl";

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => setTimeout(() => {
    let reply = "تمام يا فندم.";
    try {
      const body = JSON.parse(raw);
      const messages: Array<{ role: string; content: string }> = body.messages ?? [];
      const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const all = messages.map((m) => m.content).join("\n");
      // Two places carry real times: the time-inquiry block and the multi-day slot block.
      const slotBlock = (
        all.match(/(?:\[Verified Clinic Schedule\][^\n]*|First 3 openings[^\n]*|أول [٣3][^\n]*)/g) ?? []
      ).join(" ");
      const source = slotBlock || "";
      const times = Array.from(new Set((source.match(/(?<!\d)(\d{1,2}:\d{2})(?!\d)/g) ?? []))).slice(0, 4);
      try { if (!globalThis.__dumped) { globalThis.__dumped = true; appendFileSync("/tmp/portal-ui/prompt-sample.json", JSON.stringify(body, null, 1)); } } catch {}
      appendFileSync(
        LOG,
        JSON.stringify({ lastUser: lastUser.slice(0, 120), times, hasSlotBlock: /Available Appointment Slots|المواعيد المتاحة للحجز/.test(all), noSlots: /No slots currently available/.test(all), allLen: all.length }) + "\n",
      );
      if (times.length > 0) {
        reply = `أقرب المواعيد المتاحة: ${times.join("، ")}. تحب تحجز في أنهي واحد؟`;
      }
    } catch {
      /* keep the fallback reply */
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({ intent: "book", confidence: 0.95, action: "reply", reply, slot: null, reason: null }),
            },
          },
        ],
      }),
    );
  }, Number(process.env.STUB_DELAY_MS ?? 0)));
}).listen(3199, "127.0.0.1", () => console.log("stub llm on 3199"));
