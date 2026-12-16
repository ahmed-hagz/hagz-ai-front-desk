/**
 * Regression (2026-12-11 live run): the gateway delivered the same patient message twice,
 * because the message_create path keyed the duplicate guard on `msg.id._serialized` while the
 * unread-chat scan built `${remote}_${id}` from a bare id object. One message then consumed two
 * engine turns, sent two different replies, and advanced the thread two steps.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { stableMessageKey } from "../src/receiveFilter.js";

test("the same message as _serialized and as a bare id object has one identity", () => {
  const serialized = {
    id: { _serialized: "false_201000000001@c.us_3EB0A1B2C3", id: "3EB0A1B2C3", remote: { _serialized: "201000000001@c.us" } },
    chatId: "201000000001@c.us",
  };
  const bare = {
    id: { id: "3EB0A1B2C3", remote: { user: "201000000001", server: "c.us" } },
    chatId: "201000000001@c.us",
  };
  assert.equal(stableMessageKey(serialized), stableMessageKey(bare));
  assert.equal(stableMessageKey(serialized), "201000000001@c.us:3EB0A1B2C3");
});

test("two different messages from the same chat keep different identities", () => {
  const one = { id: { id: "AAA111", remote: { _serialized: "201000000001@c.us" } }, chatId: "201000000001@c.us" };
  const two = { id: { id: "BBB222", remote: { _serialized: "201000000001@c.us" } }, chatId: "201000000001@c.us" };
  assert.notEqual(stableMessageKey(one), stableMessageKey(two));
});

test("without a numeric id it falls back to the serialized id, then to chat + timestamp", () => {
  assert.equal(
    stableMessageKey({ id: { _serialized: "false_201000000001@c.us_XYZ" }, chatId: "201000000001@c.us" }),
    "false_201000000001@c.us_XYZ",
  );
  assert.equal(
    stableMessageKey({ id: { remote: { _serialized: "201000000001@c.us" } }, chatId: "201000000001@c.us", timestamp: 1700000000 }),
    "201000000001@c.us:1700000000",
  );
  assert.equal(stableMessageKey({ id: undefined, chatId: "", from: "", timestamp: undefined }), "");
});
