/**
 * Speech-to-text, wired 2026-12-11 for voice notes (Groq whisper-large-v3-turbo).
 *
 * Nothing imports this module: `server.ts` used to import `transcribeAudio` and never call it,
 * and README/ARCHITECTURE advertised voice-note transcription that did not exist. The claim is
 * gone from both documents. The file stays as a starting point for a buyer who wants to wire a
 * paid provider, and says so here so it does not read as something that was forgotten.
 *
 * To wire it you would need: a media fetch path for the transport in use, a provider key, a
 * per-minute cost the clinic agrees to, and tests that do not depend on a live paid provider.
 * Until all four exist, a voice note is answered with the "please type your request" notice.
 */
import { pino } from "pino";
const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
/**
 * Transcribe an audio file (base64) using LLM provider / Groq Whisper.
 * @param base64Data Base64 encoded audio string
 * @param mimeType MIME type (e.g. "audio/ogg; codecs=opus", "audio/mp4", etc.)
 * @returns Transcribed Arabic text
 */
export async function transcribeAudio(base64Data, mimeType = "audio/ogg") {
    const base = process.env.LLM_BASE_URL ?? "https://api.groq.com/openai";
    // Whisper runs on Groq, which is a different credential from the chat provider (2026-12-11):
    // with a Gemini LLM key in LLM_API_KEY the transcription call 401s.
    const key = process.env.WHISPER_API_KEY?.trim() || process.env.LLM_GROQ_FALLBACK_API_KEY?.trim() || process.env.LLM_API_KEY?.trim() || "";
    const model = process.env.WHISPER_MODEL ?? "groq/whisper-large-v3-turbo";
    try {
        const audioBuffer = Buffer.from(base64Data, "base64");
        if (audioBuffer.length < 30) {
            logger.warn({ size: audioBuffer.length }, "audio payload too small to transcribe (<30 bytes)");
            return "";
        }
        // Clean MIME type and extract clean extension
        const cleanMime = (mimeType || "audio/ogg").split(";")[0].trim().toLowerCase();
        let ext = "ogg";
        if (cleanMime.includes("mp4") || cleanMime.includes("m4a"))
            ext = "m4a";
        else if (cleanMime.includes("wav"))
            ext = "wav";
        else if (cleanMime.includes("mp3") || cleanMime.includes("mpeg"))
            ext = "mp3";
        else if (cleanMime.includes("webm"))
            ext = "webm";
        else if (cleanMime.includes("aac"))
            ext = "aac";
        logger.info({ size: audioBuffer.length, cleanMime, ext, model }, "🎙️ preparing Whisper transcription request");
        const formData = new FormData();
        const blob = new Blob([audioBuffer], { type: cleanMime });
        formData.append("file", blob, `voice.${ext}`);
        formData.append("model", model);
        formData.append("language", "ar");
        formData.append("response_format", "json");
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 20000); // 20s timeout
        const res = await fetch(`${base}/v1/audio/transcriptions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
            },
            body: formData,
            signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            logger.error({ status: res.status, errText, cleanMime, ext, size: audioBuffer.length }, "whisper transcription HTTP error");
            return "";
        }
        const data = (await res.json());
        const text = data.text?.trim() ?? "";
        logger.info({ textLength: text.length }, "✅ audio transcribed successfully");
        return text;
    }
    catch (err) {
        logger.error({ err: err?.message || err }, "audio transcription exception");
        return "";
    }
}
