/**
 * A send that cannot go out is recorded, not swallowed (2026-12-13).
 *
 * The Cloud API send now fails closed when a clinic has no credentials or when its credentials do
 * not own the number a reply was routed through. This pins what happens next: the refusal comes
 * back to the caller as a result naming the clinic, and it leaves a row in the refused_send audit
 * table — instead of a thrown error and a generic console line with no clinic in it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOutboundGate } from "../src/outboundWindow.js";

const work = mkdtempSync(path.join(tmpdir(), "hagz-send-refusal-"));

test("a transport refusal is returned with its reason and audited against the clinic", async () => {
  const file = path.join(work, "gate.db");
  const gate = createOutboundGate(file, Date.now, async () => {
    const err = new Error("clinic 4 has no Cloud API credentials");
    err.name = "CloudCredentialsMissingError";
    throw err;
  });
  const route = { clinic: 4, scope: "cloud:444", transport: "cloud" as const };
  gate.remember(route, "+201000000001", Date.now());

  const result = await gate.deliver({
    clinic: 4,
    route,
    recipient: "+201000000001",
    path: "bot_reply",
    text: "موعدك بكرة الساعة 3",
  });

  assert.equal(result.ok, false, "the send is reported as not delivered");
  assert.match(String((result as { reason?: string }).reason), /transport_refused:CloudCredentialsMissingError/);

  const db = new DatabaseSync(file);
  const row = db
    .prepare("SELECT clinic, reason FROM refused_send WHERE clinic = 4 ORDER BY id DESC LIMIT 1")
    .get() as { clinic?: number; reason?: string } | undefined;
  db.close();
  gate.close();
  assert.equal(row?.clinic, 4, "the audit row names the clinic whose reply was not sent");
  assert.match(String(row?.reason), /transport_refused/);
  rmSync(file, { force: true });
});
