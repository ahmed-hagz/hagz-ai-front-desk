/**
 * WhatsApp Business Cloud API (Meta) helpers: webhook signature check and outbound text.
 *
 * Signature: Meta signs the exact raw request body with the app secret and sends it as
 * `X-Hub-Signature-256: sha256=<hex hmac>`. We compare in constant time and fail closed.
 * Outbound: POST https://graph.facebook.com/<version>/<phone_number_id>/messages.
 */
import { assertLiveTransportRuntime, assertLiveRecipient } from "./liveTransportPolicy.js";
import { createHmac, timingSafeEqual } from "node:crypto";
export function verifyMetaSignature(rawBody, header, appSecret) {
    if (!rawBody || !header || !header.startsWith("sha256="))
        return false;
    const expected = createHmac("sha256", appSecret).update(rawBody).digest();
    const given = Buffer.from(header.slice("sha256=".length), "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
}
export function signMetaBody(rawBody, appSecret) {
    return "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
}
/** A clinic with no Cloud API credentials must fail closed, not borrow another clinic's. */
export class CloudCredentialsMissingError extends Error {
    clinic;
    constructor(clinic) {
        super(`clinic ${clinic} has no Cloud API credentials`);
        this.clinic = clinic;
        this.name = "CloudCredentialsMissingError";
    }
}
/** The credentials resolved for a clinic do not own the number id the reply was routed through. */
export class CloudCredentialMismatchError extends Error {
    clinic;
    constructor(clinic) {
        super(`clinic ${clinic} credentials do not own the routed number id`);
        this.clinic = clinic;
        this.name = "CloudCredentialMismatchError";
    }
}
// Pure request formatting is safe to test. Only the live function can make the HTTP request.
export function cloudTextRequest(opts) {
    const token = opts.accessToken;
    if (!token)
        throw new Error("a clinic Cloud API token is required");
    // v21.0 (the old default) stops being available on 21 January 2027; v26.0 is the current Graph
    // version as of 2026-12-09. Pin META_GRAPH_VERSION in production so an upgrade is deliberate.
    const version = opts.apiVersion ?? process.env.META_GRAPH_VERSION ?? "v26.0";
    const url = `https://graph.facebook.com/${version}/${opts.phoneNumberId}/messages`;
    return { url, init: {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({
                messaging_product: "whatsapp",
                recipient_type: "individual",
                to: opts.to.replace(/\D/g, ""),
                type: "text",
                text: { preview_url: false, body: opts.text },
            }),
        } };
}
export async function sendCloudText(opts) {
    assertLiveTransportRuntime();
    assertLiveRecipient(opts.to);
    if (!opts.accessToken)
        throw new Error("a clinic Cloud API token is required");
    const { url, init } = cloudTextRequest(opts);
    const res = await fetch(url, init);
    if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Cloud API send failed: ${res.status} ${detail.slice(0, 200)}`);
    }
}
/** The request a clinic's own number and token produce — or the refusal, before anything is sent. */
export function clinicCloudRequest(opts) {
    if (!opts.credentials)
        throw new CloudCredentialsMissingError(opts.clinic);
    if (opts.credentials.phoneNumberId !== opts.routedPhoneNumberId) {
        throw new CloudCredentialMismatchError(opts.clinic);
    }
    return cloudTextRequest({
        phoneNumberId: opts.credentials.phoneNumberId,
        to: opts.to,
        text: opts.text,
        accessToken: opts.credentials.accessToken,
    });
}
export async function sendClinicCloudText(opts) {
    // The refusals run first: a clinic with no credentials, or credentials that do not own the routed
    // number, never reaches the network.
    const request = clinicCloudRequest(opts);
    assertLiveTransportRuntime();
    assertLiveRecipient(opts.to);
    const res = await fetch(request.url, request.init);
    if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Cloud API send failed: ${res.status} ${detail.slice(0, 200)}`);
    }
}
