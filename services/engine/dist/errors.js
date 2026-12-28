/**
 * Engine — error types + escalate signal (T009)
 *
 * Constitution II: intent-uncertainty, LLM failure, or anything the flow cannot
 * safely continue on must move the conversation to `escalate` — never guess and
 * never confirm a real-world effect the engine did not verify.
 *
 * `EscalateError` is the in-band signal for that: the conversation layer catches it
 * and transitions to the `escalate` state; the HTTP layer replies with the ready-made
 * Arabic "تحويلك لموظف" message. Raw LLM text / stack traces never reach the customer
 * (constitution V, llm-llm.md failure contract).
 */
export class AppError extends Error {
    kind;
    constructor(kind, message) {
        super(message);
        this.name = "AppError";
        this.kind = kind;
    }
}
/**
 * Raised to route the conversation to `escalate`. `reply` (optional) is the exact
 * Arabic text to send to the customer before hand-off; when omitted the caller
 * supplies the standard escalation message.
 */
export class EscalateError extends AppError {
    reply;
    constructor(kind, message, reply = "") {
        super(kind, message);
        this.name = "EscalateError";
        this.reply = reply;
    }
}
export function isEscalateError(err) {
    return err instanceof EscalateError;
}
/**
 * Raised when a write is attempted for a time the patient never chose (2026-12-15, final acceptance).
 *
 * A booking may only be written for a time the patient named in their own message, or for the one
 * time the engine put on the table that the patient then agreed to. Anything else — a bare yes to a
 * list of times, a name, a model's own pick of the first alternative — chooses nothing, and nothing
 * is written. The caller asks which time instead.
 */
export class SlotChoiceRequiredError extends Error {
    slot;
    offered;
    constructor(slot, offered) {
        super(`no time was chosen in this conversation, so ${slot?.start_at ?? "?"} is not written`);
        this.name = "SlotChoiceRequiredError";
        this.slot = slot;
        this.offered = offered ?? null;
    }
}
