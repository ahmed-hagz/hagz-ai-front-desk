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

export type ErrorKind =
  | "LLM_UNREACHABLE" // timeout / non-2xx from LLM provider
  | "LLM_INVALID_REPLY" // JSON parse or Zod failure
  | "LOW_CONFIDENCE" // confidence below threshold
  | "BOOKING_CONFLICT" // slot no longer free
  | "IDENTITY_UNVERIFIED" // phone mismatch on cancel/modify (FR-010)
  | "STALE_SESSION" // conversation timed out
  | "INVALID_INPUT" // payload failed Zod validation
  | "NOT_FOUND"
  | "SLUG_CONFLICT" // clinic slug already taken (FR-001)
  | "NUMBER_CONFLICT"; // phone_number_id / to_number already linked (FR-010)

export class AppError extends Error {
  readonly kind: ErrorKind;

  constructor(kind: ErrorKind, message: string) {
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
  readonly reply: string;

  constructor(kind: ErrorKind, message: string, reply = "") {
    super(kind, message);
    this.name = "EscalateError";
    this.reply = reply;
  }
}

export function isEscalateError(err: unknown): err is EscalateError {
  return err instanceof EscalateError;
}
