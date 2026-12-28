/**
 * Run settings vs test settings (2026-12-10, launch plan item 5).
 *
 * The engine, gateway and scheduler all boot from environment variables. Several of those
 * variables exist only to make a controlled test run possible: the WhatsApp sender
 * allowlist (`WA_TEST_ALLOW_ONLY` / `WA_TEST_VERIFIED_LID`). If one of them is left set on a
 * clinic's machine, the product silently behaves like a test rig: every patient except one
 * number is dropped, and nobody notices until a patient complains.
 *
 * This module is called from each service's entry point, never at import time, so unit tests
 * can build apps with whatever environment they need. It answers two questions:
 *   • is this process allowed to run with these settings at all (errors → refuse to start)?
 *   • is it running in a mode an operator must know about (warnings → printed loudly)?
 */
/** How a single setting was judged. */
export interface RunSettingsIssue {
    key: string;
    problem: string;
}
export interface RunSettingsReport {
    /** Refuse to start: the process would run with unsafe or missing settings. */
    errors: RunSettingsIssue[];
    /** Allowed to start, but the operator must see this. */
    warnings: RunSettingsIssue[];
    /** True when `WA_TEST_ALLOW_ONLY` is set: inbound is limited to one sender. */
    testMode: boolean;
}
export interface RunSettingsOptions {
    service: "engine" | "gateway" | "scheduler";
    env?: Record<string, string | undefined>;
}
/**
 * Judge the run settings for one service. Pure: reads only the environment it is given, so
 * the tests can pin every rule without touching the real process environment.
 */
export declare function checkRunSettings(opts: RunSettingsOptions): RunSettingsReport;
/** Raised by `assertRunSettings`; carries the full report so a caller can log it. */
export declare class RunSettingsError extends Error {
    readonly report: RunSettingsReport;
    constructor(report: RunSettingsReport);
}
/**
 * Throw when the settings are unsafe. The message is written for the person starting the
 * service: what is wrong, and the one command that fixes it.
 */
export declare function assertRunSettings(opts: RunSettingsOptions): RunSettingsReport;
/** One-line summary of a warning, for a boot log. Never includes a secret value. */
export declare function describeRunSettingsWarning(warning: RunSettingsIssue): string;
