/**
 * Per-clinic Cloud API credentials (2026-12-13).
 *
 * The production disaster this prevents: a patient's appointment confirmation leaving on a
 * different clinic's WhatsApp number. Each clinic sends on its own number id with its own token,
 * taken from the clinic record; a clinic with no credentials, or credentials that do not own the
 * number the reply was routed through, fails closed before any request is made.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  sendClinicCloudText,
  clinicCloudRequest,
  CloudCredentialsMissingError,
  CloudCredentialMismatchError,
  cloudTextRequest,
} from "../src/cloudApi.js";

const realFetch = globalThis.fetch;
const sent: Array<{ url: string; auth: string; body: string }> = [];

function stubFetch() {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url: String(url),
      auth: String((init.headers as Record<string, string>).Authorization ?? ""),
      body: String(init.body ?? ""),
    });
    return new Response(JSON.stringify({ messages: [{ id: "wamid" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  sent.length = 0;
});

test("clinic A and clinic B each send on their own number with their own token", () => {
  const a = { phoneNumberId: "111", accessToken: "token-a" };
  const b = { phoneNumberId: "222", accessToken: "token-b" };
  const reqA = clinicCloudRequest({ clinic: 1, routedPhoneNumberId: "111", to: "+201000000001", text: "A reply", credentials: a });
  const reqB = clinicCloudRequest({ clinic: 2, routedPhoneNumberId: "222", to: "+201000000002", text: "B reply", credentials: b });
  assert.ok(reqA.url.includes("/111/messages"), `clinic A sends on its own number id: ${reqA.url}`);
  assert.ok(reqB.url.includes("/222/messages"), `clinic B sends on its own number id: ${reqB.url}`);
  assert.equal((reqA.init.headers as Record<string, string>).Authorization, "Bearer token-a");
  assert.equal((reqB.init.headers as Record<string, string>).Authorization, "Bearer token-b");
  assert.ok(String(reqA.init.body).includes("201000000001"), "clinic A's own recipient");
  assert.ok(String(reqB.init.body).includes("201000000002"), "clinic B's own recipient");
});

test("a clinic with no credentials refuses and sends nothing", async () => {
  stubFetch();
  await assert.rejects(
    () => sendClinicCloudText({ clinic: 7, routedPhoneNumberId: "777", to: "+201000000003", text: "hi", credentials: null }),
    CloudCredentialsMissingError,
  );
  assert.equal(sent.length, 0, "no request was made");
});

test("credentials that do not own the routed number refuse and send nothing", async () => {
  stubFetch();
  await assert.rejects(
    () =>
      sendClinicCloudText({
        clinic: 1,
        routedPhoneNumberId: "222",
        to: "+201000000004",
        text: "hi",
        credentials: { phoneNumberId: "111", accessToken: "token-a" },
      }),
    CloudCredentialMismatchError,
  );
  assert.equal(sent.length, 0, "no request was made");
});

test("there is no global token fallback", () => {
  process.env.META_ACCESS_TOKEN = "global-token";
  assert.throws(() => cloudTextRequest({ phoneNumberId: "111", to: "201000000001", text: "hi", accessToken: "" }));
  const withClinicToken = cloudTextRequest({
    phoneNumberId: "111",
    to: "201000000001",
    text: "hi",
    accessToken: "clinic-token",
  });
  assert.equal((withClinicToken.init.headers as Record<string, string>).Authorization, "Bearer clinic-token");
  delete process.env.META_ACCESS_TOKEN;
});
