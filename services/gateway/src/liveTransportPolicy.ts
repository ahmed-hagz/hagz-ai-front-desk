// Capture Node's test marker at module load. A later environment edit must not enable live I/O.
export const automatedTestProcess = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === "test" ||
  process.execArgv.some(arg => arg === "--test" || arg.startsWith("--test-"));

export function assertLiveTransportRuntime(): void {
  if (automatedTestProcess || process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT) {
    throw new Error("Live WhatsApp transport is unavailable in automated tests");
  }
}

/** Internal denylist, not a claim these ranges are unallocated by telephone carriers. */
export function isFixtureRecipient(value: string): boolean {
  const address = String(value).trim();
  if (/@lid$/i.test(address)) return false;
  const digits = address.replace(/@(?:c\.us|s\.whatsapp\.net)$/i, "").replace(/[^0-9]/g, "");
  return /^(?:20100000|0100000|100000)[0-9]{4}$/.test(digits);
}

export function assertLiveRecipient(to: string): void {
  if (isFixtureRecipient(to)) throw new Error("Fixture recipient is blocked on live WhatsApp");
}
