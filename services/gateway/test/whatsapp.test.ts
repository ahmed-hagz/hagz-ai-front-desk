/**
 * T025 [US1] — real WhatsApp transport: client config + session lifecycle events.
 *
 * Pure logic only (no live WhatsApp, no Chromium): the whatsapp-web.js Client is an
 * EventEmitter, so `registerClientHandlers` is exercised against a plain mock emitter
 * exactly as it would be against a real client. `buildClientConfig` proves the real
 * LocalAuth/puppeteer wiring that `createGatewayClient` passes to `new Client(...)`.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

/** Let the async client handler finish (it resolves contact info before emitting). */
const tick = () => new Promise((r) => setTimeout(r, 0));
import path from "node:path";
import { mkdtempSync, writeFileSync, readdirSync, mkdirSync, rmSync, symlinkSync } from "node:fs";

import type { SessionStatus } from "@ai-front-desk/contracts";
import type { WaMessage } from "../src/toEngine.js";
import {
  PUPPETEER_ARGS,
  buildClientConfig,
  chatIdFromPhone,
  clearStaleLocks,
  registerClientHandlers,
  type WhatsAppBus,
} from "../src/whatsapp.js";

describe("whatsapp.ts — client config (research.md R3)", () => {
  test("buildClientConfig points LocalAuth at the session dir", () => {
    const cfg = buildClientConfig("/data/wa-session");
    // LocalAuth resolves the path for the host OS — compare against the same resolve.
    assert.equal(cfg.authStrategy.dataPath, path.resolve("/data/wa-session"));
    assert.equal(cfg.puppeteer.headless, true);
  });

  test("puppeteer args are the headless-Linux safe set (root container, capped RAM)", () => {
    assert.ok(PUPPETEER_ARGS.includes("--no-sandbox"), "--no-sandbox for root Chromium");
    assert.ok(PUPPETEER_ARGS.includes("--disable-setuid-sandbox"));
    assert.ok(PUPPETEER_ARGS.includes("--disable-dev-shm-usage"), "no /dev/shm exhaustion in Docker");
  });

  test("the page is never throttled or frozen while it waits for messages", () => {
    // 2026-12-17 live: the process answered HTTP at 22:44 while the page had logged nothing since
    // 22:41:42, and a patient's message was never seen. A hidden page whose timers are throttled or
    // frozen stops delivering WhatsApp events, so these three flags are part of the config, not a
    // tuning detail.
    const args = buildClientConfig("/data/wa-session").puppeteer.args;
    for (const flag of [
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
    ]) {
      assert.ok(args.includes(flag), `${flag} keeps the WhatsApp page awake`);
    }
  });
});

describe("chatIdFromPhone", () => {
  test("bare phone gets the @c.us chat-id suffix", () => {
    assert.equal(chatIdFromPhone("201012345678"), "201012345678@c.us");
  });

  test("already-formatted chat id passes through", () => {
    assert.equal(chatIdFromPhone("201012345678@c.us"), "201012345678@c.us");
  });

  test("@lid (new WhatsApp id format) passes through", () => {
    assert.equal(chatIdFromPhone("201012345678@lid"), "201012345678@lid");
  });
});

describe("registerClientHandlers — session lifecycle (contracts/wa-events.md)", () => {
  test("qr event → session status {state:qr, qrUrl}, stored for the /qr endpoint", () => {
    const client = new EventEmitter();
    const statuses: SessionStatus[] = [];
    const bus: WhatsAppBus = { onStatus: (s) => statuses.push(s), onMessage: () => {} };
    const { getQr } = registerClientHandlers(client, bus);

    client.emit("qr", "data:image/png;base64,QR1");
    assert.deepEqual(statuses, [{ state: "qr", qrUrl: "data:image/png;base64,QR1" }]);
    assert.equal(getQr(), "data:image/png;base64,QR1");
  });

  test("ready event → session status {state:ready}, clears the stored QR", () => {
    const client = new EventEmitter();
    const statuses: SessionStatus[] = [];
    const bus: WhatsAppBus = { onStatus: (s) => statuses.push(s), onMessage: () => {} };
    const { getQr } = registerClientHandlers(client, bus);

    client.emit("qr", "data:image/png;base64,QR1");
    client.emit("ready");
    assert.deepEqual(statuses, [
      { state: "qr", qrUrl: "data:image/png;base64,QR1" },
      { state: "ready" },
    ]);
    assert.equal(getQr(), null);
  });

  test("disconnected event → session status {state:disconnected, reason}", () => {
    const client = new EventEmitter();
    const statuses: SessionStatus[] = [];
    const bus: WhatsAppBus = { onStatus: (s) => statuses.push(s), onMessage: () => {} };
    registerClientHandlers(client, bus);

    client.emit("disconnected", "connection_replaced");
    assert.deepEqual(statuses, [{ state: "disconnected", reason: "connection_replaced" }]);
  });

  test("message event → transport-shape WaMessage preserved field-for-field", async () => {
    const client = new EventEmitter();
    const messages: WaMessage[] = [];
    const bus: WhatsAppBus = { onStatus: () => {}, onMessage: (m) => messages.push(m) };
    registerClientHandlers(client, bus);

    client.emit("message", {
      from: "201012345678@c.us",
      body: "عايز أحجز كشف",
      hasMedia: false,
      type: "chat",
      timestamp: 1_752_000_000,
    });

    await tick(); // the client handler is async: it resolves contact info before emitting
    assert.equal(messages.length, 1);
    assert.equal(messages[0].from, "201012345678@c.us");
    assert.equal(messages[0].body, "عايز أحجز كشف");
    assert.equal(messages[0].hasMedia, false);
    assert.equal(messages[0].type, "chat");
    assert.equal(messages[0].timestamp, 1_752_000_000);
  });

  test("media message → hasMedia + type kept (FR-22 decided in the engine)", async () => {
    const client = new EventEmitter();
    const messages: WaMessage[] = [];
    const bus: WhatsAppBus = { onStatus: () => {}, onMessage: (m) => messages.push(m) };
    registerClientHandlers(client, bus);

    client.emit("message", {
      from: "201099999999@c.us",
      hasMedia: true,
      type: "image",
      timestamp: 1_752_000,
    });
    await tick();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].hasMedia, true);
    assert.equal(messages[0].type, "image");
    assert.equal(messages[0].body, undefined);
  });

  test("fromMe + isGroupMsg are forwarded so the receive gate can decide (ban incident fix)", async () => {
    const client = new EventEmitter();
    const messages: WaMessage[] = [];
    const bus: WhatsAppBus = { onStatus: () => {}, onMessage: (m) => messages.push(m) };
    registerClientHandlers(client, bus);

    client.emit("message", {
      from: "201012345678@c.us",
      body: "داخل المجموعة",
      hasMedia: false,
      type: "chat",
      timestamp: 1_752_000_000,
      fromMe: false,
      isGroupMsg: true,
    });

    await tick();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].fromMe, false);
    assert.equal(messages[0].isGroupMsg, true);
  });
});

describe("clearStaleLocks — SingletonLock cleanup on every boot", () => {
  test("removes all 4 Chromium lock files from {sessionDir}/session/", () => {
    const tmp = mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "gw-lock-test-"));
    const sessionDir = path.join(tmp, "session");
    mkdirSync(sessionDir, { recursive: true });

    for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket", "DevToolsActivePort"]) {
      writeFileSync(path.join(sessionDir, name), "");
    }

    assert.equal(readdirSync(sessionDir).length, 4, "all 4 lock files created");
    clearStaleLocks(tmp);
    assert.equal(readdirSync(sessionDir).length, 0, "all 4 lock files removed");

    rmSync(tmp, { recursive: true, force: true });
  });

  test("no-ops on a clean session dir (no lock files present)", () => {
    const tmp = mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "gw-lock-clean-"));
    const sessionDir = path.join(tmp, "session");
    mkdirSync(sessionDir, {recursive: true});
    clearStaleLocks(tmp);
    rmSync(tmp, {recursive: true, force: true});
  });

  test("removes the real stale-lock shape: dangling SYMLINKS (Code: 21 regression)", (t) => {
    // Chromium on Linux creates singleton locks as SYMLINKS:
    //   SingletonLock    -> "<hostname>-<pid>"   (a name that doesn't exist as a real file)
    //   SingletonSocket  -> "/tmp/.org.chromium.Chromium.<id>/SingletonSocket"
    //   SingletonCookie  -> "<token-number>"
    //
    // After an abrupt container kill, these dangling symlinks survive on the persistent
    // volume. existsSync() follows the link → returns false → the OLD clearStaleLocks
    // skipped them → the next Chrome launch failed with Code: 21.
    const tmp = mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "gw-lock-sym-"));
    const sessionDir = path.join(tmp, "session");
    mkdirSync(sessionDir, {recursive: true});

    try {
      try {
        symlinkSync(
          "65976c98b601-21",
          path.join(sessionDir, "SingletonLock"),
        );
        symlinkSync(
          "13373334030026709569",
          path.join(sessionDir, "SingletonCookie"),
        );
        symlinkSync(
          "/tmp/.org.chromium.Chromium.bPzVps/SingletonSocket",
          path.join(sessionDir, "SingletonSocket"),
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip(
            "symlinks unavailable on this Windows box (no dev mode) — covered on Linux/CI",
          );
          return;
        }
        throw err;
      }
      writeFileSync(path.join(sessionDir, "DevToolsActivePort"), "");

      assert.equal(readdirSync(sessionDir).length, 4, "stale symlinks + DevToolsActivePort present");
      clearStaleLocks(tmp);
      assert.equal(
        readdirSync(sessionDir).length,
        0,
        "stale singleton symlinks must be removed (the Code: 21 fix)",
      );
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });
});
