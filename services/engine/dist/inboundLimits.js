import { phoneKey } from "./phoneIds.js";
export const INBOUND_BODY_LIMIT = 25 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const LARGE_BODY = 128 * 1024;
const PER_CLINIC_MEDIA = 2;
const UPLOAD_DEADLINE_MS = 15_000;
const MAX_SENDERS = 10_000;
const TTL_MS = 5 * 60_000;
// 30 texts with one refill every 2 seconds (2026-12-13): 16 was reachable by an anxious patient mid-booking,
// and a patient hitting a limit feels broken. Media keeps its own tight bucket — that is where memory
// and provider cost live, text is not.
const TEXT = { capacity: 30, refillMs: 2_000 };
const MEDIA = { capacity: 3, refillMs: 30_000 };
export function createInboundLimits(now = () => performance.now(), uploadDeadlineMs = UPLOAD_DEADLINE_MS, clinicCount = () => 1) {
    let inFlight = 0;
    let nextSweep = 0;
    const buckets = new Map();
    const reserved = new WeakSet();
    const activeClinics = new Map();
    const uploadTimers = new WeakMap();
    const processing = new WeakSet();
    function finishUpload(req) {
        const timer = uploadTimers.get(req);
        if (timer)
            clearTimeout(timer);
        uploadTimers.delete(req);
    }
    function reserve(req) {
        if (reserved.has(req))
            return () => { };
        // Bodies are admitted before their clinic is known. Keep memory bounded, but give each
        // provisioned clinic room for two uploads rather than fixing capacity at two clinics.
        if (inFlight >= PER_CLINIC_MEDIA * Math.max(1, clinicCount()))
            return null;
        inFlight++;
        reserved.add(req);
        return () => { if (reserved.delete(req))
            inFlight--; };
    }
    const beforeParse = (req, res, next) => {
        const declared = req.headers["content-length"];
        const bytes = declared === undefined ? undefined : Number(declared);
        if (bytes !== undefined && bytes > INBOUND_BODY_LIMIT) {
            res.status(413).json({ error: "payload_too_large" });
            return;
        }
        // Prevent compressed requests from turning small declared bodies into large allocations.
        if ((req.get("content-encoding") || "identity").toLowerCase() !== "identity") {
            res.status(415).json({ error: "unsupported_content_encoding" });
            return;
        }
        if (bytes === undefined || bytes > LARGE_BODY) {
            const release = reserve(req);
            if (!release) {
                res.set("Retry-After", "2").status(429).json({ error: "media_busy" });
                return;
            }
            // Wall-clock deadline, not an idle timeout: a trickle of bytes does not extend it.
            const timer = setTimeout(() => {
                if (res.headersSent || res.destroyed) {
                    req.destroy();
                    return;
                }
                res.once("finish", () => req.destroy());
                res.set("Connection", "close").status(408).json({ error: "upload_timeout" });
            }, uploadDeadlineMs);
            timer.unref();
            uploadTimers.set(req, timer);
            const onClose = () => {
                finishUpload(req);
                if (!processing.has(req))
                    release();
            };
            res.once("close", onClose);
            res.once("finish", onClose);
        }
        next();
    };
    function beginMedia(req, clinic) {
        if ((activeClinics.get(clinic) ?? 0) >= PER_CLINIC_MEDIA)
            return null;
        const release = reserved.has(req) ? () => { if (reserved.delete(req))
            inFlight--; } : reserve(req);
        if (!release)
            return null;
        activeClinics.set(clinic, (activeClinics.get(clinic) ?? 0) + 1);
        processing.add(req);
        return () => {
            if (!processing.delete(req))
                return;
            release();
            const remaining = (activeClinics.get(clinic) ?? 1) - 1;
            if (remaining)
                activeClinics.set(clinic, remaining);
            else
                activeClinics.delete(clinic);
        };
    }
    function take(clinic, phone, media) {
        const at = now();
        if (at >= nextSweep) {
            nextSweep = at + 30_000;
            for (const [key, entry] of buckets)
                if (at - entry.at >= TTL_MS)
                    buckets.delete(key);
        }
        const key = `${clinic}:${phoneKey(phone).replace(/^\+(?=\d+$)/, "")}`;
        let stored = buckets.get(key);
        if (!stored) {
            if (buckets.size >= MAX_SENDERS)
                return 30;
            stored = { text: TEXT.capacity, media: MEDIA.capacity, at };
            buckets.set(key, stored);
        }
        const elapsed = Math.max(0, at - stored.at);
        stored.text = Math.min(TEXT.capacity, stored.text + elapsed / TEXT.refillMs);
        stored.media = Math.min(MEDIA.capacity, stored.media + elapsed / MEDIA.refillMs);
        stored.at = at;
        const lane = media ? "media" : "text";
        const limit = media ? MEDIA : TEXT;
        if (stored[lane] < 1)
            return Math.max(1, Math.ceil((1 - stored[lane]) * limit.refillMs / 1000));
        stored[lane]--;
        return 0;
    }
    return { take, beforeParse, finishUpload, beginMedia };
}
/** Encoded-length bound, no Buffer allocation or decoding. Standard gateway base64 is unwrapped. */
export function mediaTooLarge(base64) {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return Math.floor(base64.length * 3 / 4) - padding > MAX_MEDIA_BYTES;
}
