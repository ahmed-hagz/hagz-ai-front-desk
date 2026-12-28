/**
 * An append-only record of turns the engine could not serve (2026-12-10).
 *
 * The dashboard's own record of a skipped message is a row in the database. When the database is
 * the thing that failed — a write lock held past the busy timeout — that write fails too, and the
 * patient's message left no trace anywhere: no retry, no queue, and nobody at the clinic knew.
 *
 * So the record of a turn the engine could not serve is written to a file next to the database,
 * with nothing between the engine and the disk that can be locked. One JSON object per line, so
 * it can be tailed, counted, shipped, or alerted on without this service.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { dbFilePath } from "./db.js";
/** One journal file, rotated at this size so it can never grow without bound. */
const MAX_BYTES = 1024 * 1024;
/** Last four digits, like every other log line. */
function maskPhone(phone) {
    const digits = String(phone ?? "").replace(/\D/g, "");
    return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
}
/** Is the patient's message text allowed into the journal? */
function textAllowed() {
    const flag = String(process.env.SKIP_JOURNAL_TEXT ?? "").trim().toLowerCase();
    return flag === "1" || flag === "true" || flag === "yes";
}
/** Beside the database, on the same persistent volume. */
export function skipJournalFile() {
    return path.join(path.dirname(dbFilePath()), "skipped-turns.ndjson");
}
/**
 * Append one line. Never throws: the caller is already handling a failure.
 *
 * Only turns that were actually given up on are written — a turn that recovered on the retry is
 * not, so a line count is a count of unserved turns and an alert on it does not cry wolf.
 */
export function journalSkippedTurn(entry) {
    try {
        const file = skipJournalFile();
        mkdirSync(path.dirname(file), { recursive: true });
        rotateIfNeeded(file);
        const record = {
            at: entry.at ?? new Date().toISOString(),
            clinic_id: entry.clinic_id,
            phone: maskPhone(entry.phone),
            reason: entry.reason,
        };
        if (entry.text && textAllowed())
            record.text = entry.text;
        if (entry.error)
            record.error = entry.error;
        appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    }
    catch (err) {
        console.error("[engine] could not write the skipped-turn journal:", err);
    }
}
/** Keep the live file small: at the cap it becomes `<file>.1` and a fresh one starts. */
function rotateIfNeeded(file) {
    try {
        if (statSync(file).size < MAX_BYTES)
            return;
        renameSync(file, `${file}.1`);
    }
    catch {
        // no file yet, or a rotation that failed: appending still works
    }
}
const MAX_READ_BYTES = 256 * 1024;
/** The current file plus its one rotated predecessor, oldest first. */
function journalFiles() {
    const file = skipJournalFile();
    return [`${file}.1`, file];
}
function readLines(file, tailBytes) {
    try {
        const size = statSync(file).size;
        const raw = readFileSync(file);
        const slice = tailBytes && size > tailBytes ? raw.subarray(size - tailBytes) : raw;
        const lines = slice.toString("utf8").split("\n").filter(Boolean);
        if (tailBytes && size > tailBytes)
            lines.shift(); // the first line of a tail slice is cut
        return lines;
    }
    catch {
        return [];
    }
}
/** Every line the install still holds: the live file in full, plus its rotated predecessor. */
function journalLines() {
    const [rotated, live] = journalFiles();
    return [...readLines(rotated), ...readLines(live)];
}
/** The most recent entries, newest last (bounded read: the dashboard only needs a few). */
export function readSkippedTurns(limit = 20) {
    const out = [];
    const [rotated, live] = journalFiles();
    const lines = [...readLines(rotated, MAX_READ_BYTES), ...readLines(live, MAX_READ_BYTES)];
    for (const line of lines.slice(-Math.max(1, limit))) {
        try {
            out.push(JSON.parse(line));
        }
        catch {
            // a half-written line is not worth failing a dashboard request over
        }
    }
    return out;
}
/**
 * How many turns this install has recorded, for a count an operator can alert on.
 *
 * Counts the live file in full plus its rotated predecessor, so the number does not quietly
 * stop at a read window (2026-12-11).
 */
export function countSkippedTurns() {
    return journalLines().length;
}
