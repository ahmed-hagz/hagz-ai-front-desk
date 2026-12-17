/**
 * Inbound kind gate — 2026-12-17 live incident.
 *
 * The freshly paired session answered a `notification_template` system event (empty body, not
 * from the patient, nobody behind it) and the engine's empty-message notice reached a stranger's
 * chat seconds after pairing. The rule these tests hold: a person typing is the only thing that
 * draws a reply, a system event is dropped with its type named, and an empty body never speaks.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:http";

import { InboundFilter, isPatientTyping } from "../src/receiveFilter.js";
import { handleInbound, createInboundPipeline } from "../src/index.js";

// A gateway must state which clinic its session serves (2026-12-11).
process.env.GATEWAY_CLINIC_ID = "1";

const NOW = Date.now();

/** Spin an engine-stub that records the body and answers with a fixed Arabic reply. */
function mockEngine(reply: string): Promise<{
  port: number;
  calls: () => number;
  close: () => Promise<void>;
}> {
  let calls = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (raw) calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ reply }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        calls: () => calls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** A port nothing listens on: any engine call would produce the Arabic fallback reply. */
async function deadEngineUrl(): Promise<string> {
  const tmp = createServer();
  await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
  const { port } = tmp.address() as AddressInfo;
  await new Promise((r) => tmp.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

function readyGuard(): InboundFilter {
  const guard = new InboundFilter(() => NOW + 5_000);
  guard.setReadyAt(NOW);
  return guard;
}

/** Types WhatsApp emits on its own. None of them is a person. */
const SYSTEM_TYPES = [
  "notification_template",
  "biz_content_placeholder",
  "revoked",
  "groups_v4_invite",
  "interactive",
  "e2e_notification",
  "call_log",
  "protocol",
];

describe("isPatientTyping — the kind decision", () => {
  for (const type of SYSTEM_TYPES) {
    test(`system event ${type} is never a patient`, () => {
      const decision = isPatientTyping({ type, body: "", hasMedia: false });
      assert.equal(decision.allowed, false);
      assert.match(decision.reason, new RegExp(`type=${type}`), "the log line must name the type");
    });
  }

  test("a plain text with words is a patient", () => {
    assert.equal(isPatientTyping({ type: "chat", body: "السلام عليكم" }).allowed, true);
  });

  test("an empty body is not a patient, however it is padded", () => {
    for (const body of ["", "   ", "\u200b\u200f\u2060\ufeff", "\n\t "]) {
      const decision = isPatientTyping({ type: "chat", body });
      assert.equal(decision.allowed, false, `body ${JSON.stringify(body)} must not pass`);
      assert.equal(decision.reason, "empty body");
    }
  });

  test("a photo, a sticker or a location carries no body by design and is still a patient", () => {
    for (const type of ["image", "sticker", "location", "ptt", "document"]) {
      assert.equal(isPatientTyping({ type, body: "", hasMedia: true }).allowed, true, type);
    }
  });

  test("an untyped message with no words is refused, not guessed at", () => {
    assert.equal(isPatientTyping({ body: "" }).allowed, false);
  });
});

describe("handleInbound — the kind gate runs before any engine work", () => {
  test("notification_template → no engine call, no reply", async () => {
    process.env.ENGINE_URL = await deadEngineUrl();
    const sent: unknown[] = [];
    const outcome = await handleInbound(
      {
        from: "68930000000097@lid",
        phone: "68930000000097@lid",
        body: "",
        hasMedia: false,
        type: "notification_template",
        timestamp: Math.floor((NOW + 1_000) / 1000),
      },
      readyGuard(),
      async (chatId, text) => sent.push({ chatId, text }),
    );
    assert.equal(outcome.replySent, false);
    assert.equal(outcome.reason, "system event (type=notification_template)");
    assert.deepEqual(sent, [], "no reply of any kind — not even the engine-failure fallback");
  });

  test("a revoked (deleted) message → nothing", async () => {
    process.env.ENGINE_URL = await deadEngineUrl();
    const sent: unknown[] = [];
    const outcome = await handleInbound(
      {
        from: "201011111111@c.us",
        body: "",
        hasMedia: false,
        type: "revoked",
        timestamp: Math.floor((NOW + 1_000) / 1000),
      },
      readyGuard(),
      async (chatId, text) => sent.push({ chatId, text }),
    );
    assert.equal(outcome.replySent, false);
    assert.equal(outcome.reason, "system event (type=revoked)");
    assert.deepEqual(sent, []);
  });

  test("a text with no words → nothing", async () => {
    process.env.ENGINE_URL = await deadEngineUrl();
    const sent: unknown[] = [];
    const outcome = await handleInbound(
      {
        from: "201011111111@c.us",
        body: "  \u200b ",
        hasMedia: false,
        type: "chat",
        timestamp: Math.floor((NOW + 1_000) / 1000),
      },
      readyGuard(),
      async (chatId, text) => sent.push({ chatId, text }),
    );
    assert.equal(outcome.replySent, false);
    assert.equal(outcome.reason, "empty body");
    assert.deepEqual(sent, []);
  });

  test("a real text from a fresh number gets exactly one reply", async () => {
    const engine = await mockEngine("أهلاً بيك، تحب تحجز امتى؟");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { chatId: string; text: string }[] = [];
      const outcome = await handleInbound(
        {
          from: "201011111111@c.us",
          body: "السلام عليكم، عايز أحجز",
          hasMedia: false,
          type: "chat",
          timestamp: Math.floor((NOW + 1_000) / 1000),
        },
        readyGuard(),
        async (chatId, text) => sent.push({ chatId, text }),
      );
      assert.equal(outcome.replySent, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].chatId, "201011111111@c.us");
      assert.equal(engine.calls(), 1);
    } finally {
      await engine.close();
    }
  });

  test("a sticker is a patient kind: it reaches the engine once, the engine names it", async () => {
    const engine = await mockEngine("وصلتني رسالة من نوع مش بقدر أفتحه");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { chatId: string; text: string }[] = [];
      const outcome = await handleInbound(
        {
          from: "201011111111@c.us",
          body: "",
          hasMedia: true,
          type: "sticker",
          timestamp: Math.floor((NOW + 1_000) / 1000),
        },
        readyGuard(),
        async (chatId, text) => sent.push({ chatId, text }),
      );
      assert.equal(outcome.replySent, true);
      assert.equal(sent.length, 1, "at most one reply");
      assert.equal(engine.calls(), 1);
    } finally {
      await engine.close();
    }
  });
});

describe("createInboundPipeline — hidden-number chats, empty bodies and the reply window", () => {
  function pipeline(sent: { recipient: string; text: string }[], knownChats: string[] = []) {
    return createInboundPipeline({
      guard: readyGuard(),
      outbound: {
        remember: () => true,
        hasConversation: (_route: unknown, chatId: string) => knownChats.includes(chatId),
        deliver: async (req: { recipient: string; text: string }) => {
          sent.push({ recipient: req.recipient, text: req.text });
          return { ok: true as const, target: req.recipient };
        },
      } as never,
      account: () => "201128681205@c.us",
      clinicId: () => 1,
    });
  }

  test("a real text from a @lid chat is answered even when no phone resolved", async () => {
    const engine = await mockEngine("أهلاً بيك");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { recipient: string; text: string }[] = [];
      await pipeline(sent)({
        from: "68930000000097@lid",
        phone: "68930000000097@lid",
        body: "السلام عليكم، عايز أحجز",
        hasMedia: false,
        type: "chat",
        timestamp: Math.floor(Date.now() / 1000),
      });
      assert.equal(sent.length, 1, "a person behind a hidden number still gets an answer");
    } finally {
      await engine.close();
    }
  });

  test("an empty body in a chat with a conversation still reaches the engine", async () => {
    const engine = await mockEngine("وصلتني رسالة فاضية");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { recipient: string; text: string }[] = [];
      await pipeline(sent, ["201011111111@c.us"])({
        from: "201011111111@c.us",
        phone: "201011111111",
        body: "  \u200b ",
        hasMedia: false,
        type: "chat",
        timestamp: Math.floor(Date.now() / 1000),
      });
      assert.equal(engine.calls(), 1, "the notice is the answer to a patient we already know");
      assert.equal(sent.length, 1);
    } finally {
      await engine.close();
    }
  });

  test("an empty body in a chat with no conversation is dropped — the 2026-12-17 shape", async () => {
    const engine = await mockEngine("وصلتني رسالة فاضية");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { recipient: string; text: string }[] = [];
      await pipeline(sent)({
        from: "68930000000097@lid",
        phone: "68930000000097@lid",
        body: "",
        hasMedia: false,
        type: "notification_template",
        timestamp: Math.floor(Date.now() / 1000),
      });
      assert.deepEqual(sent, []);
      assert.equal(engine.calls(), 0, "no engine call at all");
    } finally {
      await engine.close();
    }
  });

  test("history older than the reply window is dropped before any engine work", async () => {
    const engine = await mockEngine("رد");
    process.env.ENGINE_URL = `http://127.0.0.1:${engine.port}`;
    try {
      const sent: { recipient: string; text: string }[] = [];
      await pipeline(sent)({
        from: "201011111111@c.us",
        phone: "201011111111",
        body: "رسالة قديمة",
        hasMedia: false,
        type: "chat",
        timestamp: Math.floor((Date.now() - 48 * 3_600_000) / 1000),
      });
      assert.deepEqual(sent, []);
      assert.equal(engine.calls(), 0);
    } finally {
      await engine.close();
    }
  });
});
