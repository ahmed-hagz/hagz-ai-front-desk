import path from "node:path";

export interface SessionChoice {
  sessionDir: string;
  manualTest: boolean;
  expectedTestAccount?: string;
}

/**
 * Which WhatsApp profile this process may open.
 *
 * Automated tests never reach here (the transport refuses first). A manual handset check is
 * only allowed with an explicit test account and a profile directory that is not the clinic's,
 * so a test pairing can never reuse the number that talks to patients.
 */
export function resolveSessionDir(env: NodeJS.ProcessEnv = process.env): SessionChoice {
  const productionDir = path.resolve(env.WA_SESSION_DIR ?? "./data/wa-session");
  if (env.WA_TEST_ALLOW_ONLY === undefined) return { sessionDir: productionDir, manualTest: false };
  const account = env.WA_TEST_SENDER_ACCOUNT?.trim();
  const testDir = env.WA_TEST_SESSION_DIR?.trim();
  if (!account || !/^[1-9]\d{7,14}$/.test(account) || !testDir) {
    throw new Error("Manual WhatsApp testing requires WA_TEST_SENDER_ACCOUNT and a separate WA_TEST_SESSION_DIR");
  }
  const sessionDir = path.resolve(testDir);
  if (sessionDir === productionDir || sessionDir.startsWith(productionDir + path.sep) || productionDir.startsWith(sessionDir + path.sep)) {
    throw new Error("Manual WhatsApp testing cannot use the clinic session directory");
  }
  return { sessionDir, manualTest: true, expectedTestAccount: account };
}
