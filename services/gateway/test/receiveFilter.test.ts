/**
 * Defensive inbound-message gate — regression tests for the WhatsApp ban incident
 * (2026-08-10). After a QR pairing the gateway auto-replied "حدث خطأ مؤقت..." to ~10
 * real contacts because it treated WhatsApp Web's history-sync `message` events as
 * genuinely new inbound traffic. These tests pin the filter that makes that impossible:
 *
 *   #1 ignore fromMe
 *   #2 ignore groups (and every non-private chat type)
 *   #3 ignore any message whose timestamp predates the session-ready boundary (the
 *      backlog lock — the core of the fix)
 *   #4 one reply per chat per ~10s window
 *   #5 filtered messages get NO reply at all — not even the engine-failure fallback
 *
 * All logic is pure + clock-injected, so no WhatsApp / Chromium / engine is touched.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  InboundFilter,
  BACKLOG_GRACE_MS,
  REPLY_INTERVAL_MS,
  DRAIN_WINDOW_MS,
  PairingDetector,
  type InboundMessage,
} from "../src/receiveFilter.js";

const NOW = 1_752_000_000_000; // fixed wall-clock ms for deterministic tests

/** Deterministic clock + guard on top of it. */
function mkGuard(startMs = NOW) {
  let now = startMs;
  const guard = new InboundFilter(() => now);
  return { guard, setNow: (t: number) => (now = t) };
}

function priv(phone: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return { from: `${phone}@c.us`, timestamp: Math.floor(NOW / 1000), ...over };
}

describe("InboundFilter — defensive receive gate (ban incident 2026-08-10)", () => {
  test("rejects EVERYTHING before the session is ready (no replies pre-pairing)", () => {
    const { guard } = mkGuard();
    const d = guard.shouldReply(priv("201012345678"));
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "session-not-ready");
  });

  test("#1 forMe: ignores messages the number itself sent", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    const d = guard.shouldReply(priv("201012345678", { fromMe: true }));
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "from-me");
  });

  test("#2 group chat by chat-id (@g.us) is ignored", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    const d = guard.shouldReply({
      from: "120363012345678@g.us",
      timestamp: Math.floor(NOW / 1000),
    });
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "not-direct-chat (group/broadcast/status/non-private)");
  });

  test("#2 group detected via isGroupMsg flag even if the id is ambiguous", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    const d = guard.shouldReply(
      priv("120363012345678", { isGroupMsg: true, from: "120363012345678" })
    );
    assert.equal(d.allowed, false);
  });

  test("#2 broadcasts / newsletters / status feeds are never private chats", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    const fresh = Math.floor(NOW / 1000);
    assert.equal(guard.shouldReply({ from: "120363@broadcast", timestamp: fresh }).allowed, false);
    assert.equal(guard.shouldReply({ from: "120363@newsletter", timestamp: fresh }).allowed, false);
    assert.equal(guard.shouldReply({ from: "120363@status", timestamp: fresh }).allowed, false);
  });

  test("#3 THE BACKLOG LOCK: a message older than the ready boundary is ignored", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    // a message from one hour before the session became ready — the history-sync case
    const d = guard.shouldReply(
      priv("201012345678", { timestamp: Math.floor((NOW - 3_600_000) / 1000) })
    );
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "backlog (timestamp before session start)");
  });

  test("#3 a fresh message sent after the ready boundary is the ONLY legitimate reply path", () => {
    const { guard, setNow } = mkGuard();
    guard.setReadyAt(NOW);
    setNow(NOW + 5_000);
    const d = guard.shouldReply(
      priv("201012345678", { timestamp: Math.floor((NOW + 3_000) / 1000) })
    );
    assert.equal(d.allowed, true);
  });

  test("#3 clock-skew grace: a message sent a few seconds BEFORE pairing still counts as fresh", () => {
    const { guard, setNow } = mkGuard();
    guard.setReadyAt(NOW);
    setNow(NOW + 5_000);
    // within BACKLOG_GRACE_MS of the boundary → accepted
    assert.ok(BACKLOG_GRACE_MS > 10_000);
    const d = guard.shouldReply(
      priv("201012345678", { timestamp: Math.floor((NOW - 10_000) / 1000) })
    );
    assert.equal(d.allowed, true);
  });

  test("#3 impossible future timestamps are rejected (clock-skew safety)", () => {
    const { guard, setNow } = mkGuard();
    guard.setReadyAt(NOW);
    setNow(NOW + 5_000);
    const d = guard.shouldReply(
      priv("201012345678", { timestamp: Math.floor((NOW + 3_600_000) / 1000) })
    );
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "future timestamp");
  });

  test("#3 a message with no timestamp cannot prove freshness → ignored", () => {
    const { guard } = mkGuard();
    guard.setReadyAt(NOW);
    const d = guard.shouldReply(priv("201012345678", { timestamp: undefined }));
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "missing-timestamp");
  });

  test("#4 one reply per chat per ~10s window; a 2nd fresh message in-window is dropped", () => {
    const { guard, setNow } = mkGuard();
    guard.setReadyAt(NOW);
    setNow(NOW + 1_000);
    const fresh = (atMs: number) => priv("201012345678", { timestamp: Math.floor(atMs / 1000) });

    assert.equal(guard.shouldReply(fresh(NOW + 1_000)).allowed, true); // 1st → replies
    setNow(NOW + 2_000);
    assert.equal(guard.shouldReply(fresh(NOW + 2_000)).allowed, false); // inside window → rate-limited
    assert.equal(guard.shouldReply(fresh(NOW + 3_000)).reason, "rate-limited");

    setNow(NOW + REPLY_INTERVAL_MS + 2_000); // window elapsed
    assert.equal(guard.shouldReply(fresh(NOW + REPLY_INTERVAL_MS + 2_000)).allowed, true);
  });

  test("#4 rate limiting is per-chat — two different chats both reply in the same window", () => {
    const { guard, setNow } = mkGuard();
    guard.setReadyAt(NOW);
    setNow(NOW + 1_000);
    const a = priv("201011111111", { timestamp: Math.floor((NOW + 1_000) / 1000) });
    const b = priv("201022222222", { timestamp: Math.floor((NOW + 1_000) / 1000) });

    assert.equal(guard.shouldReply(a).allowed, true); // chat A replies
    assert.equal(guard.shouldReply(b).allowed, true); // chat B replies independently
    assert.equal(guard.shouldReply(a).allowed, false); // chat A is now in its window
  });

  describe("fix #2 — post-pairing drain window (2026-08-11 recurrence)", () => {
    test("during DRAIN_WINDOW_MS after beginPairing, even a fresh message is ignored", () => {
      const { guard, setNow } = mkGuard();
      guard.beginPairing(NOW);
      setNow(NOW + 5_000);
      const d = guard.shouldReply(
        priv("201012345678", { timestamp: Math.floor((NOW + 4_000) / 1000) })
      );
      assert.equal(d.allowed, false);
      assert.equal(d.reason, "draining (history sync in progress)");
    });

    test("drain closes the grace-window leak: a message 10s BEFORE pairing gets NO reply (the 3-msg incident case)", () => {
      // A history-synced message whose timestamp sits inside BACKLOG_GRACE_MS of the
      // boundary would PASS the backlog lock (existing test #3 proves the grace accepts it)
      // — the pairing drain is what actually stops it from being auto-replied right after
      // pairing. This is exactly the 3-message auto-reply recurrence.
      const { guard, setNow } = mkGuard();
      guard.beginPairing(NOW);
      setNow(NOW + 5_000);
      const d = guard.shouldReply(
        priv("201012345678", { timestamp: Math.floor((NOW - 10_000) / 1000) })
      );
      assert.equal(d.allowed, false);
      assert.equal(d.reason, "draining (history sync in progress)");
    });

    test("drain expires: after DRAIN_WINDOW_MS a genuinely new message IS allowed", () => {
      const { guard, setNow } = mkGuard();
      guard.beginPairing(NOW);
      setNow(NOW + DRAIN_WINDOW_MS + 5_000);
      const d = guard.shouldReply(
        priv("201012345678", { timestamp: Math.floor((NOW + DRAIN_WINDOW_MS + 3_000) / 1000) })
      );
      assert.equal(d.allowed, true);
    });

    test("setReadyAt alone does NOT start the drain — drain is an explicit beginPairing step", () => {
      // The old primitive stays boundary-only for unit tests; the pairing flow must use
      // beginPairing() so a fresh message is allowed once the session is ready.
      const { guard, setNow } = mkGuard();
      guard.setReadyAt(NOW);
      setNow(NOW + 5_000);
      const d = guard.shouldReply(
        priv("201012345678", { timestamp: Math.floor((NOW + 3_000) / 1000) })
      );
      assert.equal(d.allowed, true);
    });
  });

  describe("fix #1 — PairingDetector: the boundary may only move on a genuine (re)pairing", () => {
    test("the very first ready of a process is always a pairing", () => {
      const pd = new PairingDetector();
      assert.equal(pd.onReady(), true);
    });

    test("a ready WITHOUT a QR is a reconnect, NOT a re-pair — boundary must stay (the no-reply bug)", () => {
      const pd = new PairingDetector();
      assert.equal(pd.onReady(), true); // initial pairing
      assert.equal(pd.onReady(), false); // plain reconnect → must NOT re-fix the boundary
      assert.equal(pd.onReady(), false);
    });

    test("a QR (logout → rescan) re-arms the pairing for the next ready", () => {
      const pd = new PairingDetector();
      assert.equal(pd.onReady(), true); // pairing #1
      assert.equal(pd.onReady(), false); // reconnect
      pd.onQr(); // unauthenticated — QR issued for re-pair
      assert.equal(pd.onReady(), true); // ready #N is now a genuine re-pairing
    });

    test("a transient disconnect WITHOUT a QR does NOT re-arm the pairing", () => {
      const pd = new PairingDetector();
      assert.equal(pd.onReady(), true);
      pd.onDisconnected(); // network blip — no logout, no QR
      assert.equal(pd.onReady(), false); // reconnected → boundary must NOT move
    });

    test("the 3-ready incident sequence maps to pairing, re-pair, reconnect correctly", () => {
      // ready#1 (09:55:28) → QR loop (auth lost) → logout → QR re-pair → ready#2 (10:30:35,
      // a real re-pair: boundary resets + drain) → ready#3 (10:36:30, reconnect: boundary stays).
      const pd = new PairingDetector();
      assert.equal(pd.onReady(), true); // ready #1
      pd.onQr(); // QR emitted (unauthenticated)
      pd.onDisconnected(); // logout / legacy session drop
      pd.onQr(); // QR re-pair emitted
      assert.equal(pd.onReady(), true); // ready #2 → genuine re-pair → beginPairing() runs
      assert.equal(pd.onReady(), false); // ready #3 → reconnect → boundary untouched
    });
  });
});
