/** Parse a JSON TEXT column defensively (never throw on a corrupt legacy row). */
export function parseJson(raw, fallback) {
    if (raw === null || raw === undefined || raw === "")
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
/** Stringify a JSON TEXT column (undefined → JSON null, so NOT NULL defaults survive). */
export function toJson(value) {
    return JSON.stringify(value ?? null);
}
