/**
 * One outbound line per message, always naming the recipient (2026-12-14).
 *
 * A live incident sent a message to the wrong chat and the logs could not say which chats were
 * written to: the recipient was never printed, so the affected set could only be bounded by
 * inference. Every send now leaves one line naming the destination, masked so a log is not a
 * contact list, plus enough shape (length, path, clinic) to identify the message.
 */
export function maskRecipient(target: string): string {
  const value = String(target ?? "").trim();
  if (!value) return "(none)";
  // 201110064636@c.us → 2011***36@c.us ; a LID keeps its domain and last two digits.
  return value.replace(/^(\d{4})\d+(\d{2})(@.*)$/, "$1***$2$3");
}

export function logOutbound(target: string, text: string, meta?: { path?: string; clinic?: number }): void {
  const where = [meta?.path ? `path=${meta.path}` : "", meta?.clinic !== undefined ? `clinic=${meta.clinic}` : ""]
    .filter(Boolean)
    .join(", ");
  console.log(
    `[gateway] outbound → ${maskRecipient(target)} (${String(text ?? "").length} chars${where ? `, ${where}` : ""})`,
  );
}
