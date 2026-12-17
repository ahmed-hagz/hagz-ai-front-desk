/**
 * 2026-12-14 live incident, three faults, one fixture each.
 *
 * During the first real five-minute conversation the clinic's WhatsApp session sent an outbound
 * message into a chat the patient had not written from, sent an empty body, and left no record of
 * which chats were written to. Each fixture below fails on the old code and passes on the fixed one.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createOutboundGate } from "../src/outboundWindow.js";
import {
  processMessage,
  createBrowserSender,
  phoneToChatId,
  loadPhoneToChatMap,
  replyTarget,
  assertReplyChat,
} from "../src/index.js";
import { maskRecipient } from "../src/logRecipient.js";

process.env.GATEWAY_CLINIC_ID = "1";

function engine(reply: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ reply }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const inbound = (from: string, body = "عايز أحجز موعد بكرة") => ({
  from,
  chatId: from,
  body,
  type: "chat",
  timestamp: Math.floor(Date.now() / 1000),
  isGroup: false,
  isStatus: false,
  fromMe: false,
});

describe("a reply goes back to the chat the inbound came from, and nowhere else", () => {
  test("a stale phone_to_chat.json entry cannot redirect the reply", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "reply-chat-"));
    const mapFile = path.join(dir, "phone_to_chat.json");
    // The exact shape that was on disk in production: the patient's phone mapped to a chat that
    // belongs to somebody else.
    writeFileSync(
      mapFile,
      JSON.stringify({ "201110064636": "68930148261997@lid", "201110064636@c.us": "68930148261997@lid" }),
      "utf-8",
    );
    const prevMapFile = process.env.PHONE_MAP_FILE;
    process.env.PHONE_MAP_FILE = mapFile;
    phoneToChatId.clear();
    loadPhoneToChatMap();
    assert.equal(phoneToChatId.get("201110064636"), "68930148261997@lid", "the stale entry is loaded");

    const eng = await engine("تمام، الموعد متاح");
    const prevEngine = process.env.ENGINE_URL;
    process.env.ENGINE_URL = `http://127.0.0.1:${eng.port}`;
    const sent: { chatId: string; text: string }[] = [];
    try {
      await processMessage(
        inbound("201110064636@c.us"),
        async (chatId, text) => void sent.push({ chatId, text }),
      );
      assert.equal(sent.length, 1, "one reply");
      assert.equal(sent[0].chatId, "201110064636@c.us");
      assert.notEqual(sent[0].chatId, "68930148261997@lid", "the stale map entry must not win");
    } finally {
      process.env.ENGINE_URL = prevEngine;
      if (prevMapFile === undefined) delete process.env.PHONE_MAP_FILE;
      else process.env.PHONE_MAP_FILE = prevMapFile;
      phoneToChatId.clear();
      await eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stale phone_to_chat.json entry cannot choose the destination for a chat-less inbound", async () => {
    // The production shape: the inbound carries the patient's phone but no chat id (a LID-era
    // message, or a replayed event), and the saved map still holds a chat from an older session.
    // The old code replied into that saved chat. Nothing may be sent now.
    const dir = mkdtempSync(path.join(tmpdir(), "reply-chat-"));
    const mapFile = path.join(dir, "phone_to_chat.json");
    writeFileSync(mapFile, JSON.stringify({ "201110064636": "68930148261997@lid" }), "utf-8");
    const prevMapFile = process.env.PHONE_MAP_FILE;
    process.env.PHONE_MAP_FILE = mapFile;
    phoneToChatId.clear();
    loadPhoneToChatMap();
    assert.equal(phoneToChatId.get("201110064636"), "68930148261997@lid", "the stale entry is loaded");

    const eng = await engine("تمام");
    const prevEngine = process.env.ENGINE_URL;
    process.env.ENGINE_URL = `http://127.0.0.1:${eng.port}`;
    const sent: { chatId: string; text: string }[] = [];
    try {
      await processMessage(
        { phone: "201110064636", from: "", chatId: "", body: "السلام عليكم", type: "chat",
          timestamp: Math.floor(Date.now() / 1000), isGroup: false, isStatus: false, fromMe: false },
        async (chatId, text) => void sent.push({ chatId, text }),
      );
      assert.deepEqual(sent, [], "no reply may go anywhere: there is no inbound chat to answer in");
    } finally {
      process.env.ENGINE_URL = prevEngine;
      if (prevMapFile === undefined) delete process.env.PHONE_MAP_FILE;
      else process.env.PHONE_MAP_FILE = prevMapFile;
      phoneToChatId.clear();
      await eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an inbound with no chat id sends nothing at all", () => {
    assert.equal(replyTarget({}), null);
    assert.equal(replyTarget({ from: "   " }), null);
    assert.equal(replyTarget({ from: "201110064636@c.us" }), "201110064636@c.us");
    assert.equal(replyTarget({ chatId: "201110064636@c.us" }), "201110064636@c.us");
  });

  test("any send whose chat id is not the inbound chat is refused, loudly", () => {
    assert.throws(() => assertReplyChat("201110064636@c.us", "68930148261997@lid"), /reply_chat_not_from_inbound/);
    assert.throws(() => assertReplyChat(null, "201110064636@c.us"), /reply_chat_not_from_inbound/);
    assert.doesNotThrow(() => assertReplyChat("201110064636@c.us", "201110064636@c.us"));
  });
});

describe("an empty body is refused, visibly, instead of dropped", () => {
  test("the outbound gate refuses whitespace and records the refusal", async () => {
    const calls: string[] = [];
    const gate = createOutboundGate(":memory:", Date.now, async (_route, to, text) => void calls.push(`${to}:${text}`));
    try {
      const route = { scope: "browser:fixture", clinic: 1, transport: "browser" as const };
      gate.remember(route, "201110064636@c.us", Date.now());
      for (const text of ["", "   ", "\n\t "]) {
        const result = await gate.deliver({ clinic: 1, route, recipient: "201110064636@c.us", path: "bot_reply", text });
        assert.deepEqual(result, { ok: false, reason: "outbound_empty_body" });
      }
      assert.deepEqual(calls, [], "nothing reached the transport");
      const ok = await gate.deliver({ clinic: 1, route, recipient: "201110064636@c.us", path: "bot_reply", text: "تمام" });
      assert.equal(ok.ok, true);
      assert.equal(calls.length, 1);
    } finally {
      gate.close();
    }
  });
});

describe("every outbound names its recipient", () => {
  /** The real sender, over a stub WhatsApp client — the exact call the live gateway makes. */
  const realSender = () => {
    const delivered: Array<{ chatId: string; text: string }> = [];
    const sender = createBrowserSender({
      sendMessage: async (chatId: string, text: string) => {
        delivered.push({ chatId, text });
        return {};
      },
    });
    return { sender, delivered };
  };

  test("the reply path logs the chat it wrote to, masked, and never the full number", async () => {
    const eng = await engine("الموعد بكرة الساعة ٦");
    const prevEngine = process.env.ENGINE_URL;
    process.env.ENGINE_URL = `http://127.0.0.1:${eng.port}`;
    const { sender, delivered } = realSender();
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await processMessage(inbound("201110064636@c.us"), sender);
    } finally {
      console.log = original;
      process.env.ENGINE_URL = prevEngine;
      await eng.close();
    }
    assert.equal(delivered.length, 1, "one reply left the gateway");
    // Other tests in the same process log their own sends; only this chat's line is ours.
    const outbound = lines.filter((l) => l.includes("outbound →") && l.includes("2011***36@c.us"));
    assert.equal(outbound.length, 1, `exactly one outbound line for this chat, got ${JSON.stringify(lines)}`);
    assert.ok(!lines.some((l) => l.includes("201110064636")), "the full number is never printed");
  });

  test("a scheduled send through the gate is logged too", async () => {
    const { sender, delivered } = realSender();
    const gate = createOutboundGate(":memory:", Date.now, async (_route, to, text) => sender(to, text));
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      const route = { scope: "browser:fixture", clinic: 1, transport: "browser" as const };
      gate.remember(route, "201110064636@c.us", Date.now());
      await gate.deliver({ clinic: 1, route, recipient: "201110064636@c.us", path: "reminder", text: "تذكير بموعدك" });
    } finally {
      console.log = original;
      gate.close();
    }
    assert.equal(delivered.length, 1);
    const outbound = lines.filter((l) => l.includes("outbound →") && l.includes("2011***36@c.us"));
    assert.equal(outbound.length, 1);
  });

  test("masking keeps enough shape to identify a chat and hides the rest", () => {
    assert.equal(maskRecipient("201110064636@c.us"), "2011***36@c.us");
    assert.equal(maskRecipient("68930148261997@lid"), "6893***97@lid");
    assert.equal(maskRecipient(""), "(none)");
  });
});
