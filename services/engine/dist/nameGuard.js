/**
 * The bot asked for a name the patient had just given (2026-12-10, midnight pass).
 *
 * Live transcript, n04: the patient answered a slot question with «اسمي رامي» and the next reply
 * was «تحب تحجز الساعة 5:00 مساءً…؟ من فضلك قول اسمك الكريم لتأكيد الحجز.» The name was captured
 * and stored, so the question was pure noise and reads to a patient as if the bot was not
 * listening. The name is already in the context when this runs; the ask is dropped.
 */
export function dropRepeatedNameRequest(reply, lang = "ar") {
    const text = String(reply ?? "");
    if (!text)
        return text;
    const asks = /(?:اسمك|اسم حضرتك|الاسم الكريم|ما هو اسمك|قول اسمك|اكتب اسمك|your name|what is your name|may i have your name)/i;
    if (!asks.test(text))
        return text;
    const sentences = text.split(/(?<=[.؟?!\n])/u);
    const kept = sentences.filter((s) => !asks.test(s));
    const out = kept.join("").replace(/\s{2,}/gu, " ").trim();
    if (out)
        return out;
    // The whole reply was the name request: replace it with the next real step.
    return lang === "en" ? "Thanks. Which time suits you?" : "تمام، شكراً. تحب أنهي ميعاد يناسبك؟";
}
