/** Helper to resolve real phone number & pushname for WhatsApp Web / @lid */
async function resolveContactInfo(client, msg, from) {
    let phone = from;
    let name = undefined;
    if (from && from.includes("@lid")) {
        const pupPage = client?.pupPage || msg?.client?.pupPage;
        if (pupPage) {
            try {
                const contact = await pupPage.evaluate(async (jid) => {
                    try {
                        const store = window.require?.("WAWebCollections");
                        const chat = store?.Chat?.get?.(jid);
                        const phoneFromChat = chat?.contact?.phoneNumber?.user;
                        const nameFromChat = chat?.contact?.pushname || chat?.contact?.name;
                        const wwebContact = await window.WWebJS?.getContact?.(jid);
                        return {
                            phone: phoneFromChat || wwebContact?.number,
                            name: nameFromChat || wwebContact?.pushname || wwebContact?.name
                        };
                    }
                    catch {
                        return null;
                    }
                }, from);
                if (contact) {
                    if (contact.phone && !contact.phone.includes("@"))
                        phone = contact.phone;
                    if (contact.name)
                        name = contact.name;
                }
            }
            catch (err) {
                console.warn("[gateway] pupPage.evaluate getContact error:", err);
            }
        }
        if (phone.includes("@lid") && typeof msg?.getContact === "function") {
            try {
                const c = await msg.getContact();
                const u = c?.number || c?.id?.user;
                if (u && !u.includes("@"))
                    phone = u;
                if (c?.pushname || c?.name)
                    name = c?.pushname || c?.name;
            }
            catch { }
        }
        if (phone.includes("@lid") && typeof client?.getContactById === "function") {
            try {
                const c = await client.getContactById(from);
                const u = c?.number || c?.id?.user;
                if (u && !u.includes("@"))
                    phone = u;
                if (c?.pushname || c?.name)
                    name = c?.pushname || c?.name;
            }
            catch { }
        }
    }
    // Strip @c.us or @s.whatsapp.net if present so phone is clean MSISDN
    phone = phone.replace(/@(c\.us|s\.whatsapp\.net)$/, "");
    return { phone, name };
}
/**
 * T025 [US1] — real WhatsApp transport (research.md R1/R2/R3).
 *
 * The ONLY module that touches the whatsapp-web.js client. Everything here is split into
 * pure, testable pieces + one thin constructor call:
 *
 *   buildClientConfig(sessionDir)  → LocalAuth + headless Chromium options (R3)
 *   registerClientHandlers(client) → whatsapp-web.js events → contract-typed bus events,
 *                                    plus a QR getter for the /qr endpoint (R2)
 *   chatIdFromPhone(phone)         → bare phone → WA chat id
 *   createGatewayClient(...)       → `new Client(buildClientConfig(...))` + handlers
 *
 * Session persistence is LocalAuth under WA_SESSION_DIR (R2): scan the QR once, the
 * session survives restarts. /qr re-pairs only when disconnected.
 */
import path from "node:path";
import { assertLiveTransportRuntime, assertLiveRecipient } from "./liveTransportPolicy.js";
import { stableMessageKey } from "./receiveFilter.js";
// whatsapp-web.js is CommonJS with `export = WAWebJS`; named imports fail at runtime
// because Node's cjs-module-lexer cannot always resolve the namespace shape. Default
// import + destructure is the reliable pattern under esModuleInterop.
import wweb from "whatsapp-web.js";
const { Client, LocalAuth } = wweb;
/**
 * Headless-Chromium flags that keep whatsapp-web.js stable in a root Linux container
 * (research.md R3): `--no-sandbox` for root, `--disable-dev-shm-usage` so a small
 * /dev/shm in Docker cannot crash the renderer, `--disable-setuid-sandbox` alongside.
 *
 * The three throttling flags are there because of what the log showed on 2026-12-17: the
 * gateway process was alive and answering HTTP at 22:44 while the page had written nothing since
 * 22:41:42, two and a half minutes after the session came up, and a patient's message was never
 * seen. A hidden Chrome page gets its timers throttled and can be frozen outright, which stops
 * WhatsApp's socket from delivering anything. These flags keep the page awake; they change no
 * decision and no message.
 */
export const PUPPETEER_ARGS = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
];
/** Build the whatsapp-web.js client options for a given LocalAuth session dir. */
export function buildClientConfig(sessionDir) {
    return {
        authStrategy: new LocalAuth({ dataPath: sessionDir }),
        puppeteer: {
            headless: true,
            args: [...PUPPETEER_ARGS],
        },
        protocolTimeout: 120_000,
    };
}
/**
 * Stale Chromium singleton locks left behind after an abrupt container shutdown
 * (docker compose down kills Chrome mid-session). Without removal the next Chrome
 * launch fails with `Code: 21 — profile appears to be in use`. Safe to call on
 * every boot — a clean session has no lock files.
 *
 * LocalAuth resolves `{dataPath}/session/` as the actual Chrome profile dir.
 */
import { unlinkSync } from "node:fs";
const STALE_LOCK_NAMES = ["SingletonLock", "SingletonCookie", "SingletonSocket", "DevToolsActivePort"];
export function clearStaleLocks(sessionDir) {
    const profileDir = path.join(sessionDir, "session");
    for (const name of STALE_LOCK_NAMES) {
        const fp = path.join(profileDir, name);
        try {
            // Chromium's singleton locks are SYMLINKS (`SingletonLock -> "<hostname>-<pid>"`)
            // whose target never exists as a real file. existsSync() follows the link, so a
            // stale lock left by an abruptly-killed container reads as "missing" and survives —
            // the next Chrome launch then dies with Code: 21 (profile in use on another
            // computer). unlinkSync() removes the symlink itself, so we don't pre-check with
            // existsSync(); ENOENT (nothing to clean) is the only expected miss.
            unlinkSync(fp);
            console.log(`[gateway] cleared stale lock: ${name}`);
        }
        catch (err) {
            if (err.code !== "ENOENT") {
                console.warn(`[gateway] could not remove stale lock ${name}: ${err.message}`);
            }
        }
    }
}
/** whatsapp-web.js addresses chats as `number@c.us` (or `@lid`). Bare phone → clean chat id. */
export function chatIdFromPhone(phone) {
    if (phone.includes("@"))
        return phone;
    const digits = phone.replace(/\D/g, "");
    return `${digits}@c.us`;
}
/**
 * Map whatsapp-web.js lifecycle events into contract-typed bus events.
 * Accepts any EventEmitter, so tests drive it with a plain mock.
 * Returns a QR getter the /qr endpoint reads (null once `ready`).
 */
export function registerClientHandlers(client, bus) {
    let qr = null;
    // Every timer this wiring starts is kept and unref'd (2026-12-11 round 25): two bare
    // setInterval calls held the event loop open forever, so the suite passed and then hung, and a
    // SIGTERM could not let the process exit — Docker then SIGKILLs it, which is exactly how a stale
    // Chromium lock is left behind.
    const timers = [];
    const every = (fn, ms) => {
        const handle = setInterval(fn, ms);
        handle.unref?.();
        timers.push(handle);
    };
    const stopTimers = () => {
        for (const handle of timers.splice(0))
            clearInterval(handle);
    };
    client.on("qr", (dataUrl) => {
        qr = dataUrl;
        bus.onStatus({ state: "qr", qrUrl: dataUrl });
    });
    client.on("authenticated", () => {
        console.log("[gateway] WhatsApp authenticated successfully");
        qr = null;
        bus.onStatus({ state: "ready" });
    });
    client.on("auth_failure", (msg) => {
        console.error("[gateway] WhatsApp authentication failure:", msg);
    });
    client.on("loading_screen", (percent, message) => {
        console.log(`[gateway] loading: ${percent}% - ${message}`);
    });
    client.on("change_state", (state) => {
        console.log(`[gateway] state: ${state}`);
    });
    client.on("ready", () => {
        qr = null;
        bus.onStatus({ state: "ready" });
        const info = client.info;
        console.log(`[gateway] WhatsApp logged-in account: wid=${info?.wid?._serialized || info?.wid?.user || 'unknown'} name=${info?.pushname || 'unknown'}`);
    });
    // Auto-dismiss WhatsApp Web modal overlays ("What's new", "Use here", "Update available", etc.)
    const dismissModals = async () => {
        const pupPage = client.pupPage;
        if (pupPage) {
            try {
                await pupPage.evaluate(() => {
                    const buttons = Array.from(document.querySelectorAll('button, div[role="button"], span[data-icon="x"]'));
                    for (const btn of buttons) {
                        const text = (btn.textContent || "").trim().toLowerCase();
                        if (text.includes("continue") ||
                            text.includes("ok") ||
                            text.includes("got it") ||
                            text.includes("close") ||
                            text.includes("متابعة") ||
                            text.includes("حسنا") ||
                            text.includes("فهمت") ||
                            text.includes("use here") ||
                            text.includes("استخدم هنا")) {
                            btn.click();
                        }
                    }
                    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true }));
                });
            }
            catch { }
        }
    };
    every(dismissModals, 3000);
    // Active unread message poller: guarantees catching messages and decrypting voice notes
    const processedMsgIds = new Set();
    let polling = false;
    let sessionMarkedReady = false;
    const pollUnread = async () => {
        if (polling)
            return;
        polling = true;
        const pupPage = client.pupPage;
        if (!pupPage) {
            polling = false;
            return;
        }
        try {
            const evaluation = await pupPage.evaluate(async () => {
                try {
                    const store = window.require?.("WAWebCollections");
                    if (!store || !store.Chat)
                        return { isReady: false, batch: [] };
                    const chats = store.Chat.getModelsArray ? store.Chat.getModelsArray() : [];
                    const isReady = chats.length > 0;
                    const batch = [];
                    for (const chat of chats) {
                        if (chat && !chat.isGroup) {
                            const msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                            if (msgs.length > 0) {
                                const lastMsg = msgs[msgs.length - 1];
                                if (!lastMsg.id?.fromMe) {
                                    const isVoice = lastMsg.type === "ptt" || lastMsg.type === "audio" || lastMsg.type === "voice";
                                    const phoneNum = chat.contact?.phoneNumber?.user || (chat.contact?.id?.isUser?.() && !chat.contact?.id?.isLid?.() ? chat.contact?.id?.user : null);
                                    const contactName = chat.contact?.pushname || chat.contact?.name;
                                    batch.push({
                                        chatId: typeof chat.id === "object" ? (chat.id._serialized || `${chat.id.user}@${chat.id.server}`) : String(chat.id),
                                        id: typeof lastMsg.id === "object" ? (lastMsg.id._serialized || `${lastMsg.id.remote}_${lastMsg.id.id}`) : String(lastMsg.id),
                                        idNumeric: typeof lastMsg.id === "object" ? String(lastMsg.id.id ?? "") : "",
                                        idRemote: typeof lastMsg.id?.remote === "object"
                                            ? (lastMsg.id.remote._serialized || `${lastMsg.id.remote.user}@${lastMsg.id.remote.server}`)
                                            : String(lastMsg.id?.remote || ""),
                                        from: typeof lastMsg.id?.remote === "object" ? (lastMsg.id.remote._serialized || `${lastMsg.id.remote.user}@${lastMsg.id.remote.server}`) : String(lastMsg.id?.remote || ""),
                                        phone: phoneNum,
                                        contactName,
                                        body: lastMsg.body || "",
                                        type: lastMsg.type,
                                        hasMedia: !!(lastMsg.directPath || lastMsg.mediaData || isVoice || lastMsg.hasMedia),
                                        timestamp: lastMsg.t || Math.floor(Date.now() / 1000),
                                        fromMe: false,
                                        isGroupMsg: false,
                                    });
                                }
                                if (chat.unreadCount > 0 && typeof chat.sendSeen === "function") {
                                    chat.sendSeen().catch(() => { });
                                }
                            }
                        }
                    }
                    return { isReady, batch };
                }
                catch {
                    return { isReady: false, batch: [] };
                }
            });
            if (evaluation.isReady && !sessionMarkedReady) {
                sessionMarkedReady = true;
                console.log("[gateway] WhatsApp web active session detected via WAWebCollections — signaling ready");
                bus.onStatus({ state: "ready" });
            }
            for (const item of evaluation.batch) {
                // One identity for both delivery paths: the scan hands over a bare {id, remote}, the
                // message event hands over id._serialized, and keying on either alone delivered the
                // same patient message twice (2026-12-11).
                const messageKey = stableMessageKey({
                    id: { id: item.idNumeric, remote: item.idRemote, _serialized: item.id },
                    chatId: item.chatId,
                    from: item.from,
                    timestamp: item.timestamp,
                });
                if (messageKey && !processedMsgIds.has(messageKey)) {
                    processedMsgIds.add(messageKey);
                    console.log(`[gateway] 📬 Processing unread message: type=${item.type} bodyLength=${item.body?.length ?? 0}`);
                    const downloadMediaFn = async () => {
                        return pupPage.evaluate(async (msgId) => {
                            try {
                                const store = window.require?.("WAWebCollections");
                                const dm = window.require?.("WAWebDownloadManager")?.downloadManager;
                                let msg = store?.Msg?.get(msgId);
                                if (!msg && store?.Msg?.getMessagesById) {
                                    const fetched = await store.Msg.getMessagesById([msgId]);
                                    msg = fetched?.messages?.[0];
                                }
                                if (!msg)
                                    return undefined;
                                // 1. Try standard WWebJS.downloadMedia if available
                                if (window.WWebJS && typeof window.WWebJS.downloadMedia === "function") {
                                    try {
                                        const res = await window.WWebJS.downloadMedia(msg);
                                        if (res && res.data) {
                                            return { data: res.data, mimetype: res.mimetype || msg.mimetype || "audio/ogg" };
                                        }
                                    }
                                    catch { }
                                }
                                // 2. Resolve media stage if not yet resolved
                                if (msg.mediaData?.mediaStage !== "RESOLVED" && typeof msg.downloadMedia === "function") {
                                    try {
                                        await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 });
                                    }
                                    catch { }
                                }
                                // 3. Use WAWebDownloadManager
                                if (dm) {
                                    const directPath = msg.directPath || msg.mediaData?.directPath;
                                    const encFilehash = msg.encFilehash || msg.mediaData?.encFilehash;
                                    const filehash = msg.filehash || msg.mediaData?.filehash;
                                    const mediaKey = msg.mediaKey || msg.mediaData?.mediaKey;
                                    const mediaKeyTimestamp = msg.mediaKeyTimestamp || msg.mediaData?.mediaKeyTimestamp;
                                    if (directPath && mediaKey) {
                                        const mockQpl = { addAnnotations: () => mockQpl, addPoint: () => mockQpl };
                                        const decrypted = await dm.downloadAndMaybeDecrypt({
                                            directPath,
                                            encFilehash,
                                            filehash,
                                            mediaKey,
                                            mediaKeyTimestamp,
                                            type: msg.type || "ptt",
                                            signal: new AbortController().signal,
                                            downloadQpl: mockQpl,
                                        });
                                        if (decrypted) {
                                            const data = await window.WWebJS.arrayBufferToBase64Async(decrypted);
                                            return { data, mimetype: msg.mimetype || "audio/ogg" };
                                        }
                                    }
                                }
                                return undefined;
                            }
                            catch {
                                return undefined;
                            }
                        }, item.id);
                    };
                    bus.onMessage({
                        from: item.from,
                        chatId: item.chatId,
                        phone: item.phone,
                        contactName: item.contactName,
                        body: item.body,
                        hasMedia: item.hasMedia,
                        type: item.type,
                        timestamp: item.timestamp,
                        fromMe: false,
                        isGroupMsg: false,
                        downloadMedia: downloadMediaFn,
                    });
                }
            }
        }
        catch { }
        finally {
            polling = false;
        }
    };
    every(pollUnread, 2000);
    client.on("message_create", (msg) => {
        console.log(`[gateway] RAW message_create event: fromMe=${msg.fromMe} type=${msg.type} bodyLength=${msg.body?.length ?? 0}`);
    });
    client.on("message", async (msg) => {
        let resolved = { phone: msg.from };
        try {
            resolved = await resolveContactInfo(client, msg, msg.from);
        }
        catch { }
        const msgId = stableMessageKey({ id: msg.id, chatId: msg.chatId || msg.from, from: msg.from, timestamp: msg.timestamp });
        if (msgId) {
            if (processedMsgIds.has(msgId)) {
                console.log(`[gateway] ⏩ skipping duplicate message ${msgId}`);
                return;
            }
            processedMsgIds.add(msgId);
        }
        console.log(`[gateway] 📨 RAW message received: type=${msg.type} bodyLength=${msg.body?.length ?? 0} hasMedia=${msg.hasMedia}`);
        // Robust media download with multi-strategy fallback
        const downloadMediaFn = async () => {
            if (!msg.hasMedia)
                return undefined;
            const pupPage = client.pupPage || msg.client?.pupPage;
            // Strategy 1: Direct Puppeteer browser store & DOM blob resolver
            if (pupPage && msg.id && msg.id._serialized) {
                try {
                    const customRes = await pupPage.evaluate(async (msgId) => {
                        const store = window.Store;
                        let targetMsg = store?.Msg?.get?.(msgId);
                        if (!targetMsg) {
                            targetMsg = (await store?.Msg?.getMessagesById?.([msgId]))?.messages?.[0];
                        }
                        if (!targetMsg)
                            return { error: "msg_not_found" };
                        // Trigger internal download if not resolved yet
                        if (targetMsg.mediaData && targetMsg.mediaData.mediaStage !== "RESOLVED") {
                            try {
                                if (typeof targetMsg.downloadMedia === "function") {
                                    await targetMsg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 });
                                }
                            }
                            catch { }
                        }
                        // Path A: mediaBlob already in memory
                        if (targetMsg.mediaData?.mediaBlob) {
                            try {
                                const buffer = await targetMsg.mediaData.mediaBlob.arrayBuffer();
                                let base64 = null;
                                if (window.WWebJS?.arrayBufferToBase64) {
                                    base64 = window.WWebJS.arrayBufferToBase64(buffer);
                                }
                                else if (window.WWebJS?.arrayBufferToBase64Async) {
                                    base64 = await window.WWebJS.arrayBufferToBase64Async(buffer);
                                }
                                if (base64) {
                                    return { data: base64, mimetype: targetMsg.mimetype || "audio/ogg" };
                                }
                            }
                            catch { }
                        }
                        // Path B: DownloadManager
                        const dm = store?.DownloadManager;
                        if (dm && typeof dm.downloadAndMaybeDecrypt === "function") {
                            try {
                                const mockQpl = { addAnnotations: () => mockQpl, addPoint: () => mockQpl };
                                const decrypted = await dm.downloadAndMaybeDecrypt({
                                    directPath: targetMsg.directPath,
                                    encFilehash: targetMsg.encFilehash,
                                    filehash: targetMsg.filehash,
                                    mediaKey: targetMsg.mediaKey,
                                    mediaKeyTimestamp: targetMsg.mediaKeyTimestamp,
                                    type: targetMsg.type,
                                    signal: new AbortController().signal,
                                    downloadQpl: mockQpl,
                                });
                                if (decrypted) {
                                    let base64 = null;
                                    if (window.WWebJS?.arrayBufferToBase64) {
                                        base64 = window.WWebJS.arrayBufferToBase64(decrypted);
                                    }
                                    else if (window.WWebJS?.arrayBufferToBase64Async) {
                                        base64 = await window.WWebJS.arrayBufferToBase64Async(decrypted);
                                    }
                                    if (base64) {
                                        return { data: base64, mimetype: targetMsg.mimetype || "audio/ogg" };
                                    }
                                }
                            }
                            catch { }
                        }
                        // Path C: DOM audio blob URL
                        const audioEls = Array.from(document.querySelectorAll('audio[src^="blob:"]'));
                        if (audioEls.length > 0) {
                            const lastAudio = audioEls[audioEls.length - 1];
                            if (lastAudio.src) {
                                try {
                                    const resp = await fetch(lastAudio.src);
                                    const buffer = await resp.arrayBuffer();
                                    let base64 = null;
                                    if (window.WWebJS?.arrayBufferToBase64) {
                                        base64 = window.WWebJS.arrayBufferToBase64(buffer);
                                    }
                                    if (base64) {
                                        return { data: base64, mimetype: targetMsg.mimetype || "audio/ogg" };
                                    }
                                }
                                catch { }
                            }
                        }
                        return null;
                    }, msg.id._serialized);
                    if (customRes && customRes.data) {
                        return customRes;
                    }
                }
                catch (err2) {
                    console.warn("[gateway] custom Store downloadMedia evaluation error:", err2);
                }
            }
            // Strategy 2: Standard wweb.js downloadMedia fallback
            if (typeof msg.downloadMedia === "function") {
                try {
                    const res = await msg.downloadMedia();
                    if (res && res.data)
                        return res;
                }
                catch { }
            }
            return undefined;
        };
        bus.onMessage({
            from: msg.from,
            chatId: msg.from,
            phone: resolved.phone,
            contactName: resolved.name,
            body: msg.body,
            hasMedia: msg.hasMedia,
            type: msg.type,
            timestamp: msg.timestamp,
            fromMe: msg.fromMe,
            isGroupMsg: msg.isGroupMsg,
            downloadMedia: downloadMediaFn,
        });
    });
    client.on("disconnected", (reason) => {
        bus.onStatus({ state: "disconnected", reason: String(reason) });
    });
    client.on("disconnected", stopTimers);
    return { getQr: () => qr, stopTimers };
}
/**
 * The real gateway client. `Client extends EventEmitter`, so the same handler wiring
 * drives a real session. `initialize()` is called by the caller (index.ts) — this
 * factory stays inert until then, keeping it unit-safe.
 */
export function createGatewayClient(sessionDir, bus) {
    assertLiveTransportRuntime();
    const client = new Client(buildClientConfig(sessionDir));
    const rawSend = client.sendMessage.bind(client);
    client.sendMessage = (...args) => {
        assertLiveTransportRuntime();
        assertLiveRecipient(args[0]);
        return rawSend(...args);
    };
    const handlers = registerClientHandlers(client, bus);
    return { client, ...handlers };
}
